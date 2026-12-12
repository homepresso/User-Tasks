/* eslint-disable @typescript-eslint/no-explicit-any -- specs are free-form JSON until validated */
import { z } from 'zod'
import {
  APP_ROLES, BUTTON_ACTION_KINDS, MAX_CHILDREN_PER_CONTAINER, MAX_FILTERS, MAX_LAYOUT_BYTES, MAX_PAGES, MAX_WIDGETS, PRINCIPAL_TYPES,
  appCreateSchema, appUpdateSchema, isWidgetType, nonDefaultOptions, WIDGET_CONFIG_SCHEMAS, normaliseMenu, pageFilterSchema, pageLayoutSchema, slugFrom, slugSchema, uniqueSlug, widgetIdSchema, widgetSchema,
  WIDGET_TYPES, type AppMenuItem, type AppNav, type AppPage, type AppWidget, type AudienceEntry, type PageFilter, type PageLayout, type WidgetType,
} from './schema'
import { ACTION_TYPES, RULE_TRIGGERS, normaliseRules, ruleProblems, undeclaredWrites } from './rules'
import { catalogEntry, fitsContent, WIDGET_CATALOG } from './widgets'
import { PAGE_TEMPLATES, cloneWidgets, templateById } from './templates'
import { brokenPageLinks, crossAppTabTargets, type AppDocument } from './references'
import { pageChecks } from './lint'
import { clickKindOf, clickRuleFor } from './click-rules'
import { silentRunRulesButtons } from './button-rule-links'
import { normaliseReferenceInputs } from './reference-source'
import { BUILTIN_ICON_NAMES, canonicalIcon, isKnownIcon, similarIcons } from './icon-names'
export { BUILTIN_ICON_NAMES }
import { isBindingKey, normaliseParams, normaliseVariables, type ParamDecl, type VariableDecl } from './variables'
import { appBrandSpecSchema, brandToSettings } from './brand'
import type { AppRule } from './rules'
import type { AppStyle } from './style'

/**
 * App specs (pure, client-safe; __tests__/app-spec.test.ts): ONE structured
 * proposal for a whole app — or for a change to an existing one — that the
 * AI Agent (lib/assistants), MCP clients (apps_plan / apps_apply_spec) and
 * REST callers (POST /apps/plan, /apps/apply) build and apply in one step.
 *
 *  - A spec names the app (new: `app.name`; existing: `app_id`), its pages
 *    (new pages, or `page` = an existing page's slug / id to change), each
 *    page's widgets (the whole list, or add / update / move / resize /
 *    remove), page filters, parameters, variables and rules, the app's
 *    menu, navigation, style, rules, audience and editors.
 *  - Widgets are written short: `{ type, title?, w?, h?, config? }` — the id
 *    and the default size come from the widget catalogue; every config is
 *    checked against that widget type's zod schema (never free-form).
 *  - `compileAppSpec` turns a spec (plus the existing app, when editing)
 *    into the exact service inputs (lib/services/apps.ts createApp /
 *    updateApp / createPage / updatePage / deletePage) and the app's final
 *    shape, or returns every problem as a plain-language line ("Page
 *    “Approvals” › widget 2 (chart) › group_by: use one of time, status,
 *    …") so a model can fix its spec and try again.
 *
 * Governance (who may bind what), names for the summary and applying the
 * result are server-side: lib/services/app-spec.ts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuid = z.string().regex(UUID_RE, 'Must be a UUID')
const keyRef = z.string().trim().min(1).max(80)

/* ── The spec ────────────────────────────────────────────────────────── */

const widgetBaseSpec = {
  id: widgetIdSchema.optional(),
  type: z.string().min(1).max(40),
  title: z.string().trim().max(120).nullable().optional(),
  w: z.number().int().optional(),
  h: z.number().int().optional(),
  bleed: z.boolean().optional(),
  /** auto (lists, cards, people: grow / shrink to the content up to max_h rows) or fixed (exactly h). Lists default to auto. */
  height: z.enum(['auto', 'fixed']).optional(),
  max_h: z.number().int().optional(),
  style: z.unknown().optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
  on_click: z.unknown().optional(),
}
export const widgetSpecSchema = z.object(widgetBaseSpec).strict()
export type WidgetSpec = z.infer<typeof widgetSpecSchema>

/** Where an added or moved widget goes: after / before another widget, or first / last. */
const placeSchema = { after: widgetIdSchema.optional(), before: widgetIdSchema.optional(), at: z.enum(['start', 'end']).optional() }

export const widgetAddSchema = z.object({ ...widgetBaseSpec, ...placeSchema }).strict()
export const widgetPatchSchema = z.object({
  id: widgetIdSchema,
  title: z.string().trim().max(120).nullable().optional(),
  w: z.number().int().optional(),
  h: z.number().int().optional(),
  bleed: z.boolean().optional(),
  height: z.enum(['auto', 'fixed']).optional(),
  max_h: z.number().int().optional(),
  style: z.unknown().optional(),
  /** Merged into the widget's config (a key set to null is removed); replace_config: true replaces it. */
  config: z.record(z.string(), z.unknown()).optional(),
  replace_config: z.boolean().optional(),
  move: z.object(placeSchema).strict().optional(),
  on_click: z.unknown().optional(),
}).strict()

/**
 * A widget's click in a spec (a page rule "When <widget> is clicked" is written for it, id click-<widget>):
 * open a page with the clicked row's values as its filters / parameters, open a form, or start a workflow.
 * null removes it.
 */
export const onClickSpecSchema = z.union([
  z.object({
    open_page: slugSchema,
    /** A page of another app (its slug). */
    app: slugSchema.optional(),
    /** Filter id → template, e.g. { "ticket": "{{event.row._id}}", "user": "{{event.row.userId}}" }. */
    filters: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.string().max(400)).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    mode: z.enum(['navigate', 'panel_right', 'modal']).optional(),
  }).strict(),
  z.object({ open_form: z.string().regex(UUID_RE, 'Must be a UUID'), params: z.record(z.string(), z.unknown()).optional(), mode: z.enum(['panel_right', 'modal', 'navigate']).optional() }).strict(),
  z.object({ start_workflow: z.string().regex(UUID_RE, 'Must be a UUID'), inputs: z.record(z.string(), z.string().max(2000)).optional() }).strict(),
])

export const pageSpecSchema = z.object({
  /** An existing page (slug or id) to change; omitted: a new page. */
  page: keyRef.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  slug: slugSchema.optional(),
  icon: z.string().trim().max(60).nullable().optional(),
  /** Not in the menu (opened from buttons / panels only). */
  hidden: z.boolean().optional(),
  /** The lowest app role that may open the page. */
  min_role: z.enum(['viewer', 'contributor', 'editor']).optional(),
  /** Cards in a row line up (default true). */
  equal_rows: z.boolean().optional(),
  /** Start a NEW page from a starter template (its widgets and filters); widgets / add_widgets come after. */
  template: z.string().max(40).optional(),
  /** Page filters (replaced). */
  filters: z.array(z.unknown()).max(MAX_FILTERS).optional(),
  /** Every widget of the page in reading order (replaces the page's widgets). */
  widgets: z.array(z.unknown()).max(MAX_WIDGETS).optional(),
  add_widgets: z.array(z.unknown()).max(MAX_WIDGETS).optional(),
  update_widgets: z.array(z.unknown()).max(MAX_WIDGETS).optional(),
  remove_widgets: z.array(z.string().max(40)).max(MAX_WIDGETS).optional(),
  params: z.array(z.unknown()).optional(),
  variables: z.array(z.unknown()).optional(),
  rules: z.array(z.unknown()).optional(),
}).strict()
export type PageSpec = z.infer<typeof pageSpecSchema>

const APP_SETTING_KEYS = ['name', 'slug', 'subtitle', 'description', 'icon', 'color', 'brand', 'nav', 'menu', 'params', 'variables', 'rules', 'style'] as const

export const appSpecSchema = z.object({
  /** An existing app (id or slug) to change; omitted: a new app (app.name required). */
  app_id: keyRef.optional(),
  /** App settings: name, slug, subtitle, description, icon, color, brand ({ accent, secondary, header, header_background, header_height, banner_url, colors, density, radius } — lib/apps/brand.ts), nav, menu, params, variables, rules, style. */
  app: z.record(z.string(), z.unknown()).optional(),
  pages: z.array(pageSpecSchema).max(MAX_PAGES).optional(),
  /** Existing pages (slugs or ids) to delete. */
  delete_pages: z.array(keyRef).max(MAX_PAGES).optional(),
  /** Pages (slugs) in menu order, first to last; pages not listed keep their order after them. */
  page_order: z.array(keyRef).max(MAX_PAGES).optional(),
  /** Who may open the app (replaced): users, teams and roles with viewer / contributor. */
  audience: z.array(z.object({ type: z.enum(PRINCIPAL_TYPES), id: uuid, role: z.enum(APP_ROLES).default('viewer') }).strict()).max(500).optional(),
  /** User ids who may edit the app (replaced; you stay an editor). */
  editors: z.array(uuid).max(50).optional(),
}).strict()
export type AppSpec = z.input<typeof appSpecSchema>

/** The JSON schema of a spec (for MCP / REST / the Agent's reference). */
export function appSpecJsonSchema(): unknown {
  try { return z.toJSONSchema(appSpecSchema, { io: 'input', unrepresentable: 'any' }) } catch { return null }
}

/* ── Plain-language errors ───────────────────────────────────────────── */

const KIND_OPTIONS: Array<[RegExp, readonly string[]]> = [
  [/(^|\.)(action)$/, BUTTON_ACTION_KINDS],
  [/(^|\.)actions\.\d+$/, ['detail', 'open_page', 'open_url', 'start_workflow', 'open_form']],
  [/(^|\.)target$/, ['form', 'page', 'report', 'table', 'url']],
  [/(^|\.)(menu|items)\.\d+$/, ['url', 'form', 'page', 'report', 'record', 'workflow', 'tasks', 'divider', 'heading', 'group']],
  [/(^|\.)then\.\d+$|(^|\.)else\.\d+$|on_error\.\d+$/, ACTION_TYPES],
  [/(^|\.)when$/, RULE_TRIGGERS],
]

const INPUT_HINTS: Record<string, string> = {
  assignee: '"me", a user id from apps_search, or { "filter": "<page filter id>" }',
  person: '"me", a user id from apps_search, or { "filter": "<page filter id>" }',
  team: '"my_teams", a team id from apps_search, or { "filter": "<page filter id>" }',
  form_id: 'a form id from apps_search (kind form), or { "filter": "<page filter id>" }',
  workflow_id: 'a workflow id from apps_search (kind workflow), or { "filter": "<page filter id>" }',
  table_id: 'a data table id from apps_search (kind table), or { "filter": "<page filter id>" }',
  report_id: 'a report id from apps_search (kind report)',
  reference_id: 'an API reference id from apps_search (kind reference)',
  agent_id: 'an agent id from apps_search (kind agent)',
  date_range: '{ "preset": "7d" | "30d" | "90d" | "365d" | "this_month" | "last_month" | "this_quarter" | "last_quarter" | "this_year" | "last_year" | "all" }, { "from", "to" }, or { "filter": "<page filter id>" }',
  status: '"open", "completed", "all", or { "filter": "<page filter id>" }',
}

function pathText(path: ReadonlyArray<PropertyKey>): string {
  return path.map(String).join('.') || 'value'
}

/** One zod issue → one sentence (with the allowed values / the setting names when that helps). */
export function issueText(issue: any, widgetType?: string | null): string {
  const path: PropertyKey[] = Array.isArray(issue?.path) ? issue.path : []
  const at = pathText(path)
  const last = String(path[path.length - 1] ?? '')
  switch (issue?.code) {
    case 'invalid_value':
      return `${at}: use one of ${(issue.values ?? []).map((v: unknown) => JSON.stringify(v)).join(', ')}`
    case 'unrecognized_keys': {
      const keys = (issue.keys ?? []).map((k: string) => `"${k}"`).join(', ')
      if (widgetType && isWidgetType(widgetType) && (path.length === 0 || (path.length === 1 && path[0] === 'config'))) {
        const allowed = settingsOf(widgetType)
        return `${at === 'value' ? 'config' : at}: ${keys} ${issue.keys?.length === 1 ? 'is not a setting' : 'are not settings'} of a ${widgetType} widget — its settings are ${allowed.join(', ') || '(none)'}`
      }
      return `${at}: ${keys} ${issue.keys?.length === 1 ? 'is not allowed here' : 'are not allowed here'}`
    }
    case 'invalid_union': {
      if (issue.note === 'No matching discriminator' || issue.discriminator) {
        const parent = pathText(path.slice(0, -1))
        const options = KIND_OPTIONS.find(([re]) => re.test(parent))?.[1]
        return `${at}: unknown ${issue.discriminator ?? 'kind'}${options ? ` — use one of ${options.join(', ')}` : ''}`
      }
      if (INPUT_HINTS[last]) return `${at}: use ${INPUT_HINTS[last]}`
      return `${at}: not a valid value`
    }
    case 'invalid_type':
      if (issue.input === undefined || /received undefined/.test(String(issue.message))) return `${at}: required (${issue.expected})`
      return `${at}: expected ${issue.expected}`
    case 'invalid_format':
      if (INPUT_HINTS[last]) return `${at}: use ${INPUT_HINTS[last]}`
      return `${at}: ${issue.message}`
    case 'too_big':
      return `${at}: at most ${issue.maximum}${issue.origin === 'string' ? ' characters' : issue.origin === 'array' ? ' items' : ''}`
    case 'too_small':
      return `${at}: at least ${issue.minimum}${issue.origin === 'string' ? ' characters' : issue.origin === 'array' ? ' items' : ''}`
    default:
      return `${at}: ${issue?.message ?? 'invalid'}`
  }
}

/** The config keys of a widget type (for "its settings are …"). */
function settingsOf(type: WidgetType): string[] {
  return Object.keys((WIDGET_CONFIG_SCHEMAS[type] as unknown as { shape?: Record<string, unknown> }).shape ?? {})
}

/* ── Compiling ───────────────────────────────────────────────────────── */

export interface ExistingApp {
  id: string
  slug: string
  name: string
  menu: AppMenuItem[]
  nav?: AppNav
  params?: ParamDecl[]
  variables?: VariableDecl[]
  rules?: AppRule[]
  style?: AppStyle
  audience: AudienceEntry[] | null
  editors: string[] | null
  pages: AppPage[]
}

export type PageOp =
  | { op: 'create'; slug: string; title: string; input: Record<string, any> }
  | { op: 'update'; page_id: string; slug: string; title: string; input: Record<string, any>; before: AppPage; changed: string[] }

export interface CompiledSpec {
  mode: 'create' | 'edit'
  /** createApp input (create) or updateApp patch (edit; null: no app setting changes). */
  app: Record<string, any> | null
  pages: PageOp[]
  /** Existing pages to delete (ids). */
  deletes: Array<{ id: string; slug: string; title: string }>
  /** Final menu order (slugs), when the spec sets one. */
  order: string[] | null
  /** The app as it will be (for governance, names and the summary). */
  doc: Omit<AppDocument, 'pages'> & { pages: Array<{ slug: string; title: string; icon?: string | null; layout: PageLayout; filters: PageFilter[] }> }
  /** Per page: widgets added / changed / removed (for the summary). */
  changes: Array<{ slug: string; title: string; created: boolean; added: AppWidget[]; updated: string[]; removed: string[]; resized: string[]; moved: string[] }>
  warnings: string[]
}

export type CompileResult = { ok: true; compiled: CompiledSpec } | { ok: false; errors: string[] }

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

function freshWidgetId(type: string, taken: Set<string>): string {
  const base = type.replace(/_/g, '-')
  let n = 1
  while (taken.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

function placeAt(list: AppWidget[], widget: AppWidget, place: { after?: string; before?: string; at?: 'start' | 'end' }, errors: string[], where: string): void {
  const idx = (id: string) => list.findIndex((w) => w.id === id)
  if (place.after) {
    const i = idx(place.after)
    if (i < 0) { errors.push(`${where}: after "${place.after}" — no widget with that id on the page`); list.push(widget); return }
    list.splice(i + 1, 0, widget)
  } else if (place.before) {
    const i = idx(place.before)
    if (i < 0) { errors.push(`${where}: before "${place.before}" — no widget with that id on the page`); list.push(widget); return }
    list.splice(i, 0, widget)
  } else if (place.at === 'start') list.unshift(widget)
  else list.push(widget)
}

/** Spec shorthand in a widget config → the stored form (reference inputs: { var: "x" } → { filter: "var.x" }, {{filter.x}} → {{filter:x}}). */
export function specConfig(config: Record<string, unknown>): Record<string, unknown> {
  if (!config || typeof config !== 'object' || (!('reference_inputs' in config) && !('reference_where' in config))) return config
  const out: Record<string, unknown> = { ...config }
  if ('reference_inputs' in config) out.reference_inputs = normaliseReferenceInputs(config.reference_inputs)
  // reference_where: the same clauses as a built where list ({ from: { var: "x" } } shorthand too).
  if (Array.isArray(config.reference_where)) out.reference_where = ((normaliseReferenceInputs({ w: { build: config.reference_where } }) as Record<string, { build: unknown[] }>).w.build)
  return out
}

/** A short widget spec → a full widget (defaults from the catalogue), or problems. */
function buildWidget(raw: unknown, taken: Set<string>, where: string, errors: string[], warnings: string[]): AppWidget | null {
  const shape = widgetAddSchema.safeParse(raw)
  if (!shape.success) {
    for (const issue of shape.error.issues) errors.push(`${where}: ${issueText(issue)}`)
    return null
  }
  const s = shape.data
  if (!isWidgetType(s.type)) {
    errors.push(`${where}: unknown widget type "${s.type}" — use one of ${WIDGET_TYPES.join(', ')} (apps_spec_reference lists them; its widget_types option gives their settings)`)
    return null
  }
  const e = catalogEntry(s.type)
  const label = `${where} (${s.type})`
  const id = s.id ?? freshWidgetId(s.type, taken)
  if (taken.has(id)) { errors.push(`${label}: the id "${id}" is already used on this page`); return null }
  const w = s.w ?? e.w
  const h = s.h ?? e.h
  const cw = clamp(w, e.minW, e.maxW)
  const ch = clamp(h, e.minH, e.maxH)
  if (cw !== w || ch !== h) warnings.push(`${label}: size ${w}×${h} adjusted to ${cw}×${ch} (a ${e.title} is ${e.minW}–${e.maxW} wide, ${e.minH}–${e.maxH} high)`)
  const candidate: Record<string, unknown> = { id, type: s.type, w: cw, h: ch, config: specConfig(s.config ?? {}) }
  if (s.title !== undefined) candidate.title = s.title
  if (s.bleed ?? e.bleed) candidate.bleed = true
  const height = s.height ?? (fitsContent(s.type) ? 'auto' : undefined)
  if (height) candidate.height = height
  if (s.max_h !== undefined) candidate.max_h = clamp(s.max_h, Math.max(2, e.minH), 30)
  if (s.style !== undefined && s.style !== null) candidate.style = s.style
  const parsed = widgetSchema.safeParse(candidate)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const p = issue.path[0] === 'config' ? issue.path.slice(1) : issue.path
      errors.push(`${label} › ${issueText({ ...issue, path: p }, s.type)}`)
    }
    return null
  }
  taken.add(id)
  return parsed.data as unknown as AppWidget
}

/** Widget inputs bound to page filters ({ filter: id }), click targets and filter actions → the filter ids they name. */
function filterRefs(value: unknown, out: Set<string> = new Set(), key = ''): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => filterRefs(v, out, key))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // { filter: "param.x" | "var.x" | "sys.…" } binds a parameter / variable / system value, not a page filter.
      if (k === 'filter' && typeof v === 'string' && v) { if (!isBindingKey(v)) out.add(v) }
      // open_page `filters` names the TARGET page's filters; params map names form parameters.
      else if (k !== 'filters') filterRefs(v, out, k)
    }
  } else if (typeof value === 'string' && key !== 'html') {
    for (const m of value.matchAll(/\{\{\s*filter[:.]([a-z][a-z0-9_]{0,39})\s*\}\}/g)) out.add(m[1])
  }
  return out
}

function pageLabel(spec: PageSpec, i: number, existing?: AppPage | null): string {
  const title = spec.title ?? existing?.title
  return `Page ${i + 1}${title ? ` “${title}”` : ''}`
}

/**
 * A spec (+ the existing app when editing) → service inputs and the app's
 * final shape, or every problem in plain language. Pure.
 */
export function compileAppSpec(rawSpec: unknown, existing: ExistingApp | null): CompileResult {
  const errors: string[] = []
  const warnings: string[] = []
  const top = appSpecSchema.safeParse(rawSpec)
  if (!top.success) return { ok: false, errors: top.error.issues.slice(0, 20).map((i) => `spec › ${issueText(i)}`) }
  const spec = top.data
  const mode: 'create' | 'edit' = existing ? 'edit' : 'create'
  if (!existing && spec.app_id) return { ok: false, errors: [`App “${spec.app_id}” not found (or you can't edit it)`] }

  // App settings.
  let app: Record<string, any> | null = null
  const settings = spec.app ?? {}
  const unknown = Object.keys(settings).filter((k) => !(APP_SETTING_KEYS as readonly string[]).includes(k))
  if (unknown.length) errors.push(`app: ${unknown.map((k) => `"${k}"`).join(', ')} ${unknown.length === 1 ? 'is not an app setting' : 'are not app settings'} — app settings are ${APP_SETTING_KEYS.join(', ')}${unknown.some((k) => k === 'audience' || k === 'editors') ? ' (audience and editors go at the top level of the spec)' : ''}`)
  const appInput: Record<string, any> = { ...Object.fromEntries(Object.entries(settings).filter(([k]) => (APP_SETTING_KEYS as readonly string[]).includes(k))), ...(spec.audience ? { audience: spec.audience } : {}), ...(spec.editors ? { editors: spec.editors } : {}) }
  // The brand shorthand (lib/apps/brand.ts): the accent is the app colour, the rest is merged into nav.
  if ('brand' in appInput) {
    const parsedBrand = appBrandSpecSchema.safeParse(appInput.brand ?? {})
    delete appInput.brand
    if (!parsedBrand.success) for (const issue of parsedBrand.error.issues) errors.push(`app.brand › ${issueText(issue)}`)
    else {
      if (parsedBrand.data.accent !== undefined && appInput.color !== undefined && appInput.color !== parsedBrand.data.accent) warnings.push('app.brand.accent and app.color differ: the app colour is brand.accent')
      const mapped = brandToSettings(parsedBrand.data, (appInput.nav as Record<string, unknown> | undefined) ?? (existing?.nav as Record<string, unknown> | undefined))
      if ('color' in mapped) appInput.color = mapped.color
      appInput.nav = mapped.nav
    }
  }
  // App rules may store only into app variables: declare the missing ones (B5; type inferred), with a plan warning.
  if (Array.isArray(appInput.rules)) {
    const appVars = Array.isArray(appInput.variables) ? appInput.variables : existing?.variables ?? []
    const missing = undeclaredWrites(normaliseRules(appInput.rules), normaliseVariables(appVars).map((v) => v.name))
    if (missing.length) {
      appInput.variables = [...appVars, ...missing.map((m) => ({ name: m.name, type: m.type }))]
      for (const m of missing) warnings.push(`Declares app variable “${m.name}” (${m.type}): app rule “${m.rule}” stores into it (${m.path})`)
    }
  }
  if (mode === 'create') {
    if (!settings.name) errors.push('app.name: a new app needs a name (or give app_id to change an existing app)')
    const parsed = appCreateSchema.safeParse(appInput)
    if (!parsed.success) for (const issue of parsed.error.issues) errors.push(`app › ${issueText(issue)}`)
    else app = appInput
  } else if (Object.keys(appInput).length) {
    const parsed = appUpdateSchema.safeParse(appInput)
    if (!parsed.success) for (const issue of parsed.error.issues) errors.push(`app › ${issueText(issue)}`)
    else app = appInput
  }

  // Pages.
  const existingPages = existing?.pages ?? []
  const findPage = (key: string) => existingPages.find((p) => p.id === key || p.slug === key.toLowerCase())
  const deletes: CompiledSpec['deletes'] = []
  for (const key of spec.delete_pages ?? []) {
    const p = findPage(key)
    if (!p) errors.push(`delete_pages: no page “${key}” in this app`)
    else deletes.push({ id: p.id, slug: p.slug, title: p.title })
  }
  const deletedIds = new Set(deletes.map((d) => d.id))
  const takenSlugs = new Set(existingPages.filter((p) => !deletedIds.has(p.id)).map((p) => p.slug))
  const ops: PageOp[] = []
  const changes: CompiledSpec['changes'] = []
  const finalPages = new Map<string, { slug: string; title: string; icon?: string | null; layout: PageLayout; filters: PageFilter[]; position: number }>()
  existingPages.filter((p) => !deletedIds.has(p.id)).forEach((p) => finalPages.set(p.id, { slug: p.slug, title: p.title, icon: p.icon, layout: p.layout, filters: p.filters, position: p.position }))
  if (mode === 'create' && !(spec.pages ?? []).length) errors.push('pages: a new app needs at least one page (the first page is its home page)')
  const seenExisting = new Set<string>()
  /** Pages whose rules this spec writes (checked with ruleProblems below). */
  const rulesPages = new Set<string>()

  ;(spec.pages ?? []).forEach((ps, i) => {
    const before = ps.page ? findPage(ps.page) ?? null : null
    const where = pageLabel(ps, i, before)
    if (ps.page && !before) { errors.push(`${where}: no page “${ps.page}” in this app${mode === 'create' ? ' (a new app has no pages yet — leave out "page")' : ''}`); return }
    if (before && deletedIds.has(before.id)) { errors.push(`${where}: it is also in delete_pages`); return }
    if (before && seenExisting.has(before.id)) { errors.push(`${where}: this page is listed twice`); return }
    if (before) seenExisting.add(before.id)
    if (!before && !ps.title) { errors.push(`${where}: a new page needs a title`); return }
    if (before && ps.template) errors.push(`${where}: a template only starts a NEW page — use widgets / add_widgets on an existing page`)
    if (ps.widgets && (ps.add_widgets || ps.update_widgets || ps.remove_widgets)) errors.push(`${where}: give either widgets (the whole list) or add_widgets / update_widgets / remove_widgets, not both`)

    const title = ps.title ?? before!.title
    // Slug: kept for an existing page unless given; new pages get one from the title.
    let slug = before?.slug ?? ''
    if (ps.slug && ps.slug !== before?.slug) {
      if (takenSlugs.has(ps.slug)) errors.push(`${where}: the slug "${ps.slug}" is already used by another page`)
      if (before) takenSlugs.delete(before.slug)
      slug = ps.slug
    } else if (!before) slug = uniqueSlug(slugFrom(title, 'page'), takenSlugs)
    takenSlugs.add(slug)

    // Filters.
    let filters: PageFilter[] = before?.filters ?? []
    const template = ps.template ? templateById(ps.template) : null
    if (ps.template && !template) errors.push(`${where}: unknown template "${ps.template}" — use one of ${PAGE_TEMPLATES.map((t) => t.id).join(', ')}`)
    if (template && !ps.filters) filters = template.filters
    if (ps.filters) {
      const list: PageFilter[] = []
      ps.filters.forEach((f, j) => {
        const parsed = pageFilterSchema.safeParse(f)
        if (!parsed.success) for (const issue of parsed.error.issues) errors.push(`${where} › filter ${j + 1} › ${issueText(issue)}`)
        else if (list.some((x) => x.id === parsed.data.id)) errors.push(`${where} › filter ${j + 1}: the id "${parsed.data.id}" is used twice`)
        else list.push(parsed.data)
      })
      filters = list
    }

    // Widgets.
    const added: AppWidget[] = []
    const updated: string[] = []
    const resized: string[] = []
    const moved: string[] = []
    let removed: string[] = []
    let widgets: AppWidget[] = before ? before.layout.widgets.map((w) => ({ ...w })) : []
    const taken = new Set<string>()
    if (template) {
      widgets = cloneWidgets(template.layout.widgets, [])
      widgets.forEach((w) => taken.add(w.id))
      added.push(...widgets)
    }
    if (ps.widgets) {
      removed = before ? before.layout.widgets.map((w) => w.id) : []
      widgets = []
      taken.clear()
      added.length = 0
      ps.widgets.forEach((raw, j) => {
        const wd = buildWidget(raw, taken, `${where} › widget ${j + 1}`, errors, warnings)
        if (wd) { widgets.push(wd); added.push(wd) }
      })
      // Same id as before: a change, not a removal.
      const kept = new Set(widgets.map((w) => w.id))
      const was = new Set(removed)
      removed = removed.filter((id) => !kept.has(id))
      for (const w of [...added]) if (was.has(w.id)) { updated.push(w.id); added.splice(added.indexOf(w), 1) }
    } else {
      widgets.forEach((w) => taken.add(w.id))
      for (const id of ps.remove_widgets ?? []) {
        if (!widgets.some((w) => w.id === id)) { errors.push(`${where} › remove_widgets: no widget "${id}" on this page`); continue }
        widgets = widgets.filter((w) => w.id !== id)
        removed.push(id)
      }
      ;(ps.update_widgets ?? []).forEach((raw, j) => {
        const label = `${where} › update_widgets ${j + 1}`
        const p = widgetPatchSchema.safeParse(raw)
        if (!p.success) { for (const issue of p.error.issues) errors.push(`${label}: ${issueText(issue)}`); return }
        const patch = p.data
        const at = widgets.findIndex((w) => w.id === patch.id)
        if (at < 0) { errors.push(`${label}: no widget "${patch.id}" on this page${before ? '' : ' (use widgets / add_widgets on a new page)'}`); return }
        const cur = widgets[at]
        const e = catalogEntry(cur.type)
        let config: Record<string, unknown> = { ...(cur.config as Record<string, unknown>) }
        if (patch.config) {
          if (patch.replace_config) config = { ...patch.config }
          else for (const [k, v] of Object.entries(patch.config)) { if (v === null) delete config[k]; else config[k] = v }
        }
        const w = patch.w ?? cur.w
        const h = patch.h ?? cur.h
        const cw = clamp(w, e.minW, e.maxW)
        const ch = clamp(h, e.minH, e.maxH)
        if (cw !== w || ch !== h) warnings.push(`${label} (${cur.type}): size ${w}×${h} adjusted to ${cw}×${ch}`)
        const candidate: Record<string, unknown> = { ...cur, w: cw, h: ch, config: specConfig(config) }
        if (patch.title !== undefined) candidate.title = patch.title
        if (patch.bleed !== undefined) candidate.bleed = patch.bleed
        if (patch.height !== undefined) candidate.height = patch.height
        if (patch.max_h !== undefined) candidate.max_h = clamp(patch.max_h, Math.max(2, e.minH), 30)
        if (patch.style !== undefined) { if (patch.style === null) delete candidate.style; else candidate.style = patch.style }
        const parsed = widgetSchema.safeParse(candidate)
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            const pp = issue.path[0] === 'config' ? issue.path.slice(1) : issue.path
            errors.push(`${label} (${cur.type} “${cur.id}”) › ${issueText({ ...issue, path: pp }, cur.type)}`)
          }
          return
        }
        const next = parsed.data as unknown as AppWidget
        if (cw !== cur.w || ch !== cur.h) resized.push(cur.id)
        if (patch.config || patch.title !== undefined || patch.style !== undefined || patch.bleed !== undefined || patch.height !== undefined || patch.max_h !== undefined) updated.push(cur.id)
        widgets[at] = next
        if (patch.move) {
          widgets.splice(at, 1)
          placeAt(widgets, next, patch.move, errors, label)
          moved.push(cur.id)
        }
      })
      ;(ps.add_widgets ?? []).forEach((raw, j) => {
        const label = `${where} › add_widgets ${j + 1}`
        const place = raw && typeof raw === 'object' ? raw as { after?: string; before?: string; at?: 'start' | 'end' } : {}
        const wd = buildWidget(raw, taken, label, errors, warnings)
        if (!wd) return
        placeAt(widgets, wd, place, errors, label)
        added.push(wd)
      })
    }
    if (widgets.length > MAX_WIDGETS) errors.push(`${where}: at most ${MAX_WIDGETS} widgets on a page (${widgets.length})`)

    // Containers name widgets of the page; inputs name filters of the page.
    const ids = new Set(widgets.map((w) => w.id))
    for (const w of widgets) {
      const children = w.type === 'tabs' ? (w.config as any).tabs.flatMap((t: any) => t.widgets ?? []) : w.type === 'section' ? (w.config as any).widgets : []
      for (const c of children) if (!ids.has(c)) errors.push(`${where} › ${w.type} “${w.id}”: it holds "${c}", which is not a widget on this page`)
      if (children.length > MAX_CHILDREN_PER_CONTAINER) errors.push(`${where} › ${w.type} “${w.id}”: at most ${MAX_CHILDREN_PER_CONTAINER} widgets`)
    }
    // on_click: a page rule per clicked widget (replacing that widget's earlier click-<id> rule).
    const clicks = new Map<string, unknown>()
    const noteClick = (raw: unknown, id: string | undefined) => { if (raw && typeof raw === 'object' && 'on_click' in (raw as Record<string, unknown>) && id) clicks.set(id, (raw as Record<string, unknown>).on_click) }
    ;(ps.widgets ?? []).forEach((raw, j) => noteClick(raw, (raw as any)?.id ?? (ps.widgets ? widgets[j]?.id : undefined)))
    for (const raw of ps.add_widgets ?? []) noteClick(raw, (raw as any)?.id ?? added.find((w) => w.type === (raw as any)?.type && !clicks.has(w.id))?.id)
    for (const raw of ps.update_widgets ?? []) noteClick(raw, (raw as any)?.id)
    let clickRules: AppRule[] | null = null
    if (clicks.size) {
      clickRules = [...((ps.rules ?? before?.layout.rules ?? []) as AppRule[])]
      for (const [id, raw] of clicks) {
        const w = widgets.find((x) => x.id === id)
        const at = `${where} › widget “${id}” › on_click`
        const ruleId = `click-${id}`.slice(0, 40)
        clickRules = clickRules.filter((r) => r.id !== ruleId)
        if (raw === null) continue
        if (!w) { errors.push(`${at}: no widget with that id`); continue }
        if (!clickKindOf(w.type)) { errors.push(`${at}: a ${w.type} widget raises no click`); continue }
        const parsed = onClickSpecSchema.safeParse(raw)
        if (!parsed.success) { errors.push(`${at}: use { open_page, filters?, params?, mode? }, { open_form, params? } or { start_workflow, inputs? }`); continue }
        const c = parsed.data as any
        const choice = c.open_page ? { kind: 'page' as const, page_slug: c.open_page, params: c.params, filters: c.filters, mode: c.mode, ...(c.app ? { app: c.app } : {}) }
          : c.open_form ? { kind: 'form' as const, form_id: c.open_form, params: c.params, mode: c.mode }
          : { kind: 'workflow' as const, workflow_id: c.start_workflow, inputs: c.inputs }
        const rule = { ...clickRuleFor(w, choice as never, clickRules.map((r) => r.id), w.title ?? undefined), id: ruleId }
        clickRules.push(rule)
      }
    }
    const filterIds = new Set(filters.map((f) => f.id))
    for (const w of widgets) {
      for (const f of filterRefs(w.config)) if (!filterIds.has(f)) errors.push(`${where} › ${w.type} “${w.id}”: it uses the page filter "${f}", which this page doesn't have — add it to the page's filters (${filterIds.size ? `it has ${[...filterIds].join(', ')}` : 'it has none'})`)
    }

    // Layout (with options, params, variables and rules).
    const options = { hidden: ps.hidden ?? before?.layout.options?.hidden ?? false, min_role: ps.min_role ?? before?.layout.options?.min_role ?? 'viewer', ...((ps.equal_rows ?? before?.layout.options?.equal_rows) === false ? { equal_rows: false } : {}) }
    const layoutRaw: Record<string, unknown> = { widgets }
    if (nonDefaultOptions(options)) layoutRaw.options = options
    const params = ps.params ?? before?.layout.params
    let variables = ps.variables ?? before?.layout.variables
    const rules = clickRules ?? ps.rules ?? before?.layout.rules
    if (clickRules) rulesPages.add(slug)
    // Page rules may store into page or app variables: declare missing ones on the page (B5; type inferred), with a plan warning.
    if (ps.rules) {
      rulesPages.add(slug)
      const appVars = normaliseVariables(app?.variables ?? existing?.variables ?? []).map((v) => v.name)
      const pageVars = normaliseVariables(variables ?? []).map((v) => v.name)
      const missing = undeclaredWrites(normaliseRules(ps.rules), [...appVars, ...pageVars])
      if (missing.length) {
        variables = [...(variables ?? []), ...missing.map((m) => ({ name: m.name, type: m.type }))] as typeof variables
        for (const m of missing) warnings.push(`${where}: declares page variable “${m.name}” (${m.type}): rule “${m.rule}” stores into it (${m.path})`)
      }
    }
    if (params?.length) layoutRaw.params = params
    if (variables?.length) layoutRaw.variables = variables
    if (rules?.length) layoutRaw.rules = rules
    const layoutParsed = pageLayoutSchema.safeParse(layoutRaw)
    if (!layoutParsed.success) {
      for (const issue of layoutParsed.error.issues) {
        if (issue.path[0] === 'widgets') continue // already reported per widget
        errors.push(`${where} › ${issueText(issue)}`)
      }
      return
    }
    const layout = layoutParsed.data as unknown as PageLayout
    if (JSON.stringify(layout).length > MAX_LAYOUT_BYTES) errors.push(`${where}: the page is too large (over ${MAX_LAYOUT_BYTES / 1024} KB) — split it into two pages`)

    if (before) {
      const input: Record<string, any> = {}
      const changed: string[] = []
      if (ps.title !== undefined && ps.title !== before.title) { input.title = ps.title; changed.push('title') }
      if (slug !== before.slug) { input.slug = slug; changed.push('slug') }
      if (ps.icon !== undefined && ps.icon !== before.icon) { input.icon = ps.icon; changed.push('icon') }
      if (ps.filters) { input.filters = filters; changed.push('filters') }
      const layoutChanged = JSON.stringify(layout) !== JSON.stringify(before.layout)
      if (layoutChanged) { input.layout = layout; changed.push('layout') }
      if (changed.length) ops.push({ op: 'update', page_id: before.id, slug, title, input, before, changed })
      finalPages.set(before.id, { slug, title, icon: ps.icon !== undefined ? ps.icon : before.icon, layout, filters, position: before.position })
    } else {
      const input: Record<string, any> = { title, slug, layout, filters }
      if (ps.icon !== undefined) input.icon = ps.icon
      ops.push({ op: 'create', slug, title, input })
      finalPages.set(`new:${slug}`, { slug, title, icon: ps.icon ?? null, layout, filters, position: 1000 + i })
    }
    changes.push({ slug, title, created: !before, added, updated: [...new Set(updated)], removed, resized: [...new Set(resized)], moved })
  })

  // Final order.
  let order: string[] | null = null
  const all = [...finalPages.values()].sort((a, b) => a.position - b.position)
  if (spec.page_order) {
    const slugs = new Set(all.map((p) => p.slug))
    const unknownOrder = spec.page_order.filter((s) => !slugs.has(s.toLowerCase()) && !existingPages.some((p) => p.id === s))
    if (unknownOrder.length) errors.push(`page_order: no page ${unknownOrder.map((s) => `“${s}”`).join(', ')} in the app`)
    order = spec.page_order.map((s) => existingPages.find((p) => p.id === s)?.slug ?? s.toLowerCase())
    const rank = new Map(order.map((s, i) => [s, i]))
    all.sort((a, b) => (rank.get(a.slug) ?? 1000 + a.position) - (rank.get(b.slug) ?? 1000 + b.position))
  }
  if (all.length > MAX_PAGES) errors.push(`An app can have at most ${MAX_PAGES} pages (${all.length})`)
  if (mode === 'edit' && !all.length) errors.push('delete_pages: an app needs at least one page')

  const menu = app?.menu !== undefined ? normaliseMenu(app.menu) : existing?.menu ?? []
  const doc = {
    icon: (app?.icon !== undefined ? app.icon : null) as string | null,
    menu,
    settings: {
      nav: app?.nav ?? existing?.nav,
      params: app?.params ?? existing?.params ?? [],
      variables: app?.variables ?? existing?.variables ?? [],
      rules: app?.rules ?? existing?.rules ?? [],
      style: app?.style ?? existing?.style,
    },
    pages: all.map((p) => ({ slug: p.slug, title: p.title, icon: p.icon ?? null, layout: p.layout, filters: p.filters })),
  }
  errors.push(...iconProblems(doc, new Set(ops.map((o) => o.slug)), !!app && ('icon' in app || 'menu' in app)))
  // Rules this spec writes, checked like the builder does (unknown variables, widgets, filters, pages).
  const ruleCheck = rulesCheck(doc, rulesPages, Array.isArray(app?.rules))
  errors.push(...ruleCheck.errors)
  warnings.push(...ruleCheck.warnings)
  for (const ref of crossAppTabTargets(doc)) errors.push(`${ref.where}: a tab shows the page "${ref.id}" of the app "${ref.app}" — tabs show pages of this app; use a button or menu entry with app to open it there`)
  for (const ref of brokenPageLinks(doc, existing?.slug ?? null)) errors.push(`${ref.where}: links to the page "${ref.id}", which is not in the app — use the slug of one of its pages (${doc.pages.map((p) => p.slug).join(', ')})`)
  if (!errors.length && !ops.length && !deletes.length && !app && !order) errors.push('The spec changes nothing — say what to add or change')
  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 40) }
  return { ok: true, compiled: { mode, app, pages: ops, deletes, order, doc, changes, warnings: [...new Set([...warnings, ...designWarnings(doc)])] } }
}

/**
 * ruleProblems for the rules a spec writes (page rules: page + app
 * declarations of that page; app rules: app declarations only). Errors block
 * the plan with the exact fix; warnings (an unknown {{var.x}} read) are listed.
 */
function rulesCheck(doc: CompiledSpec['doc'], pages: ReadonlySet<string>, appRules: boolean): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const settings = (doc.settings ?? {}) as { params?: unknown; variables?: unknown; rules?: unknown }
  const appParams = normaliseParams(settings.params).map((p) => p.name)
  const appVarDecls = normaliseVariables(settings.variables)
  const appVars = appVarDecls.map((v) => v.name)
  const slugs = doc.pages.map((p) => p.slug)
  const fix = 'declare it (page or app variables) or use one of the declared ones'
  const report = (where: string, list: ReturnType<typeof ruleProblems>) => {
    for (const p of list) {
      const text = `${where} › rule “${p.rule}”${p.path ? ` › ${p.path}` : ''}: ${p.message}${/Unknown variable/.test(p.message) ? ` — ${fix}` : ''}`
      if (p.level === 'error') errors.push(text)
      else warnings.push(text)
    }
  }
  if (appRules) {
    report('app.rules', ruleProblems(normaliseRules(settings.rules), { params: appParams, vars: appVars, varTypes: new Map(appVarDecls.map((v) => [v.name, v.type])), filters: [], widgets: new Map(), pages: slugs })
      // App rules have no page of their own: widget / filter names are checked on the page that runs them.
      .filter((p) => !/is not on this page|is not a Buttons widget/.test(p.message)))
  }
  const appRuleList = normaliseRules(settings.rules)
  for (const page of doc.pages) {
    // A "Run its rules" button no rule reacts to does nothing when clicked (lib/apps/button-rule-links.ts).
    for (const b of silentRunRulesButtons(page.layout.widgets, page.layout.rules ?? [], appRuleList)) warnings.push(`Page “${page.title}” › button “${b.label}” (${b.widget}, button ${b.index}): it runs its rules, but no rule reacts to it — add a page rule { when: { type: "button_click", widget: "${b.widget}", button: ${b.index} }, then: [...] }`)
    if (!pages.has(page.slug) || !page.layout.rules?.length) continue
    report(`Page “${page.title}”`, ruleProblems(page.layout.rules, {
      params: [...appParams, ...(page.layout.params ?? []).map((p) => p.name)],
      vars: [...appVars, ...(page.layout.variables ?? []).map((v) => v.name)],
      varTypes: new Map([...appVarDecls, ...(page.layout.variables ?? [])].map((v) => [v.name, v.type])),
      filters: page.filters.map((f) => f.id),
      widgets: new Map(page.layout.widgets.map((w) => [w.id, { type: w.type }])),
      pages: slugs,
    }))
  }
  return { errors, warnings }
}

/** Icon names the app can't draw (they would fall back to the grid icon), in plain language. */
function iconProblems(doc: CompiledSpec['doc'], pages: ReadonlySet<string>, appSettings: boolean): string[] {
  const out: string[] = []
  const check = (value: unknown, where: string) => {
    if (typeof value !== 'string' || !value.trim() || isKnownIcon(value)) return
    const exact = canonicalIcon(value)
    out.push(`${where}: "${value}" is not an icon${exact ? ` — write it as "${exact}"` : ` — use an icon name such as ${similarIcons(value).join(', ')} (any lucide icon by its PascalCase name; apps_spec_reference lists the built-in set), a Material Symbols icon (material:school), or an uploaded icon (svg:<id>)`}`)
  }
  const walk = (value: unknown, where: string) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${where}.${i}`))
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'icon') check(v, `${where}.icon`)
      else if (k === 'icons' && v && typeof v === 'object' && !Array.isArray(v)) for (const [val, name] of Object.entries(v as Record<string, unknown>)) check(name, `${where}.icons.${val}`)
      else if (k !== 'html' && k !== 'style') walk(v, `${where}.${k}`)
    }
  }
  // Only what this spec writes: an existing app's untouched pages never block a change.
  if (appSettings) { check(doc.icon, 'app.icon'); walk(doc.menu, 'app.menu') }
  for (const p of doc.pages) {
    if (!pages.has(p.slug)) continue
    check(p.icon, `Page “${p.title}” › icon`)
    for (const w of p.layout.widgets) walk(w.config, `Page “${p.title}” › ${w.type} “${w.id}”`)
  }
  return out
}

/* ── Design checks (warnings, not errors) ────────────────────────────── */

const HEX = /#[0-9a-f]{6}\b/i

/** Gentle design feedback: raw colours, missing titles, crowded rows, empty pages. */
export function designWarnings(doc: CompiledSpec['doc']): string[] {
  const out: string[] = []
  for (const page of doc.pages) {
    const where = `Page “${page.title}”`
    if (!page.layout.widgets.length) out.push(`${where} has no widgets yet`)
    let row = 0
    for (const w of page.layout.widgets) {
      if (w.style && HEX.test(JSON.stringify(w.style))) out.push(`${where} › ${w.type} “${w.id}”: uses custom colours — keep the theme's colours unless the person asked for these`)
      const titled = !['heading', 'page_header', 'divider', 'spacer', 'nav_bar', 'actions', 'text', 'announcement', 'image', 'tabs', 'section'].includes(w.type)
      if (titled && !w.title) out.push(`${where} › ${w.type} “${w.id}”: add a title so people (and screen readers) know what it shows`)
      row += w.w
      if (row > 12) row = w.w
    }
    // The builder's design checks (lib/apps/lint.ts): placeholder labels, duplicate / redundant navigation, the page header's place.
    const nav = (doc.settings as { nav?: { style?: string } } | undefined)?.nav
    const checkApp = { nav: { style: (nav?.style ?? 'tabs') as AppNav['style'] }, menu: (doc.menu ?? []) as AppMenuItem[], pages: doc.pages.map((p) => ({ slug: p.slug, title: p.title, icon: p.icon ?? null, hidden: p.layout.options?.hidden })) }
    for (const c of pageChecks(checkApp, { title: page.title, widgets: page.layout.widgets })) {
      if (c.code === 'missing_title' || c.code === 'empty_page' || c.severity !== 'warning') continue
      out.push(`${where} › ${c.message}`)
    }
  }
  return [...new Set(out)].slice(0, 15)
}

/* ── Summary (the confirmation card) ─────────────────────────────────── */

export type NameLookup = (kind: string, id: string) => string | null

const WIDGET_TITLE = new Map(WIDGET_CATALOG.map((e) => [e.type, e.title]))

/** A widget in one short phrase: “Chart “Claims by status”” (with the object it shows, when known). */
export function widgetPhrase(w: AppWidget, name: NameLookup = () => null): string {
  const kind = WIDGET_TITLE.get(w.type) ?? w.type
  const c = w.config as Record<string, any>
  const obj = ['form_id', 'workflow_id', 'table_id', 'report_id', 'agent_id'].map((k) => (typeof c?.[k] === 'string' ? name(k, c[k]) : null)).find(Boolean)
  const buttons = w.type === 'actions' ? (c.buttons ?? []).map((b: any) => b.label).filter(Boolean) : []
  return `${kind}${w.title ? ` “${w.title}”` : ''}${buttons.length ? `: ${buttons.map((b: string) => `“${b}”`).join(', ')}` : ''}${obj ? ` (${obj})` : ''}`
}

export interface SpecSummary {
  title: string
  lines: string[]
  warnings: string[]
  preview: { columns: string[]; rows: string[][]; total: number; caption?: string }
}

export function summariseSpec(compiled: CompiledSpec, opts: { appName: string; name?: NameLookup; principal?: (type: string, id: string) => string | null }): SpecSummary {
  const name = opts.name ?? (() => null)
  const lines: string[] = []
  const creating = compiled.mode === 'create'
  const a = compiled.app ?? {}
  if (creating) {
    const nav = (a.nav as AppNav | undefined)?.style
    lines.push(`New app “${opts.appName}”${a.subtitle ? ` — ${a.subtitle}` : ''}${nav ? ` · ${nav} navigation` : ''}`)
  } else {
    const changed = Object.keys(a).filter((k) => k !== 'audience' && k !== 'editors')
    if (changed.length) lines.push(`App settings: ${changed.join(', ')}`)
  }
  for (const ch of compiled.changes) {
    if (ch.created) {
      lines.push(`${creating && compiled.changes[0] === ch ? 'Home page' : 'New page'} “${ch.title}” (/${ch.slug}): ${ch.added.length} widget${ch.added.length === 1 ? '' : 's'}`)
    } else {
      const parts = [
        ch.added.length ? `add ${ch.added.map((w) => widgetPhrase(w, name)).join(', ')}` : '',
        ch.updated.length ? `change ${ch.updated.map((id) => `“${id}”`).join(', ')}` : '',
        ch.resized.length ? `resize ${ch.resized.map((id) => `“${id}”`).join(', ')}` : '',
        ch.moved.length ? `move ${ch.moved.map((id) => `“${id}”`).join(', ')}` : '',
        ch.removed.length ? `remove ${ch.removed.map((id) => `“${id}”`).join(', ')}` : '',
      ].filter(Boolean)
      lines.push(`Page “${ch.title}”: ${parts.join('; ') || 'settings'}`)
    }
  }
  for (const d of compiled.deletes) lines.push(`Delete page “${d.title}” (/${d.slug})`)
  if (compiled.order) lines.push(`Menu order: ${compiled.order.join(' → ')}`)
  if (Array.isArray(a.menu)) lines.push(`Menu: ${a.menu.length} extra entr${a.menu.length === 1 ? 'y' : 'ies'}`)
  if (Array.isArray(a.rules)) lines.push(`App rules: ${a.rules.length}`)
  const pageRules = compiled.doc.pages.reduce((n, p) => n + (p.layout.rules?.length ?? 0), 0)
  if (pageRules) lines.push(`Page rules: ${pageRules}`)
  if (Array.isArray(a.audience)) {
    const who = (a.audience as AudienceEntry[]).map((e) => `${opts.principal?.(e.type, e.id) ?? e.type} (${e.role ?? 'viewer'})`)
    lines.push(who.length ? `Shared with: ${who.slice(0, 8).join(', ')}${who.length > 8 ? ` and ${who.length - 8} more` : ''}` : 'Shared with: nobody yet (only its editors and app builders see it)')
  } else if (creating) lines.push('Not shared yet: only you and app builders see it until you set the audience')
  if (Array.isArray(a.editors)) lines.push(`Editors: ${(a.editors as string[]).map((id) => opts.principal?.('user', id) ?? id).join(', ') || 'you'}`)

  const warnings = [...compiled.warnings]
  const removedCount = compiled.changes.reduce((n, c) => n + c.removed.length, 0)
  if (removedCount) warnings.unshift(`Removes ${removedCount} widget${removedCount === 1 ? '' : 's'}`)
  if (compiled.deletes.length) warnings.unshift(`Deletes ${compiled.deletes.length} page${compiled.deletes.length === 1 ? '' : 's'} with their widgets`)
  // Drafts vs live: lib/services/app-spec.ts adds the line (saved as a draft / publishes / live without drafts).

  const rows: string[][] = []
  for (const page of compiled.doc.pages) {
    const ch = compiled.changes.find((c) => c.slug === page.slug)
    const fresh = new Set(ch?.added.map((w) => w.id) ?? [])
    const changed = new Set([...(ch?.updated ?? []), ...(ch?.resized ?? []), ...(ch?.moved ?? [])])
    for (const w of page.layout.widgets) {
      if (ch && !ch.created && !fresh.has(w.id) && !changed.has(w.id)) continue
      if (!ch) continue
      rows.push([page.title, `${widgetPhrase(w, name)}${ch.created || fresh.has(w.id) ? '' : ' (changed)'}`, `${w.w}×${w.h}`])
    }
  }
  return {
    title: creating ? `Build app “${opts.appName}”` : `Update app “${opts.appName}”`,
    lines,
    warnings,
    preview: { columns: ['Page', 'Widget', 'Size'], rows: rows.slice(0, 40), total: rows.length, caption: `${creating ? 'Widgets' : 'New and changed widgets'} in reading order (size: columns of 12 × rows)` },
  }
}

/* ── Guide (for the Agent and MCP clients) ───────────────────────────── */

export const APP_DESIGN_GUIDE = [
  'Building apps: an app is pages of widgets on a 12-column grid (widgets flow left to right in reading order; w = columns 1–12, h = rows of ~40px), page filters that widget inputs bind to, a menu, an audience (viewers / contributors) and editors.',
  'Workflow: (1) discover real objects with apps_search (forms, workflows, data tables, reports, teams, people, roles, agents, API references, columns of a table) and read what you bind (forms_get for a form\'s fields and parameters, data_tables_get for columns, workflows_get for start parameters); never invent ids. If something the app needs does not exist (e.g. the claim form), build it first (build_plan / forms_create) and use its id. (2) Draft ONE complete spec and call apps_plan to check it — fix every error it lists (they say exactly what is wrong) and call again. (3) Call apps_apply_spec with the same spec: the person sees the plan and confirms; it is applied in one step (nothing is left half-built if a step fails). (4) Afterwards check apps_access_check; if people in the audience can\'t use a form or workflow the app shows, offer apps_access_grant (only grants the person may give, confirmed).',
  'Changes to an existing app: spec { app_id, pages: [{ page: "<slug>", add_widgets / update_widgets / remove_widgets }] } — add_widgets items take after / before / at to place them; update_widgets { id, config (merged), w, h, title, move }; read the page first (apps_page_get) to know the widget ids.',
  'Good defaults:',
  '- Page structure: a home page that answers "what do I need to do?" (buttons to start the main requests, the person\'s own items, their tasks), then one page per audience or job (e.g. "My claims", "Approvals" for managers with min_role contributor or hidden pages opened from buttons, "Insights" with charts). 2–5 pages; keep each page focused (4–10 widgets).',
  '- Layout: put the primary actions first (actions widget w 12 h 2, or tiles), then metrics in a row (3–4 kpi / metric widgets of w 3–4, h 3–4), then lists and charts side by side (w 6 each, h 7–10) or full width (w 12) for grids and Kanban boards. Rows add up to 12 (a short row is stretched to the edge). Use page_header or heading only as the FIRST widget, and only when the page needs an introduction — the app header already shows the app name.',
  '- One navigation: the app\'s own navigation (nav.style tabs / top / sidebar) lists the pages. Add a nav_bar widget only to replace it, and then list EVERY page in it (it hides the app tabs on that page); never show both, never list a page twice. Use nav_bar or menu entries for extra links / forms with real labels.',
  '- Labels: every menu entry, button, tile, tab and link gets a real label that says where it goes or what it does ("New claim", "Travel policy") — never "Link", "Page", "Form", "New tile" or "Tab 1".',
  '- Titles and sizes: give every data widget a short title ("My tasks", "Team queue", "Tasks by status"). Lists, cards and people widgets follow their content (height auto, the default) — omit h for them or give the most rows they may take as max_h; cards on the same row line up. Do not make a list tall for one or two rows.',
  '- Icons: give every page an icon (lucide name: House for home, ClipboardCheck for approvals, ChartColumn for insights; any lucide icon works by its PascalCase name — Trash2 delete, RotateCcw restore, Archive, UserX, Ban); menu entries for pages use the page icon (omit their icon), and the app icon stays the app\'s own.',
  '- Sizes (w×h): actions 12×2 · kpi / metric 3×3 or 4×4 · chart 6×7 · sla 4×5 · task_list 6×8 · kanban 12×10 · data_grid 12×9 · my_submissions 6×6 · form_embed 7×12 · heading 12×2 · agent_kpis 12×3 · agent_trend 8×7 · agent_breakdown 4×7. Omit w / h to get the catalogue default.',
  '- Widgets for common asks: "New X" button → actions with { kind: "new_submission", form_id }; "my X" → my_submissions (form_id) or data_grid / filtered_list over the table with a filter; "approvals queue" → task_list { scope: "queue" } (or "team") with workflow_id; "SLA chart" → sla_trend / sla_breakdown / sla; counts → kpi / metric; trends → chart { group_by: "time" }; by status → chart { group_by: "status", chart: "donut" }.',
  '- Agent chat (agent_chat { agent_id, greeting?, placeholder?, params? }): a chat box that sends the viewer\'s questions to an agent (contributors who may run agents). When the agent declares parameters (agents_get → output_config.parameters), map them in params { <parameter name>: value source } — the same value sources as form params ({ from: "filter", filter }, { from: "system", key: "user_id" | "url_param" … }, { from: "static", value }, { from: "variable", name }) — they are sent with every message, checked against the agent\'s declarations, and table rows are read with the viewer\'s access. Map every required parameter without a default, or each message is refused.',
  '- Agent usage dashboards ("how many agents ran", "who uses agents", "use cases", "models used", per person / team / workspace): agent_kpis (w 12 h 3: runs, people, success rate, average duration, tokens, estimated cost USD; metrics to pick tiles, compare for the change), agent_trend (runs / tokens / cost per day, week or month, stack_by outcome | agent | entry | model), agent_breakdown (by agent = top agents, use_case = the agent\'s first tag or the agent / the in-product Agent\'s capability, entry = workflow / API / MCP / app / chat, model, provider, outcome; chart horizontal_bar | bar | donut | pie | table; click { filter } on by agent sets a filter other agent widgets bind agent_id to), agent_leaderboard (by person | team), agent_recent_runs. Common config: scope me | reports | my_teams | team (team: <team id> or a team filter) | workspace | auto (the widest each viewer may see), date_range (default last 30 days; bind a date_range filter), agent_id, include all | agents | assistant. The server enforces scope per viewer: members see their own runs, team leads their teams, managers their reports, View agents the workspace (names per person at workspace scope need View event stream or Manage the Agent) — a viewer outside the scope sees an explanation, not data. For a leadership page use scope auto or workspace with audience viewers who hold View agents; for a personal page scope me.',
  '- Task lists (task_list): viewers get a search box (title, description, process, assignee, task id), a sort menu and a filter panel with removable chips (allow_search / allow_sort / allow_filter, all on by default). Set the starting view with sort { field: due | priority | created | updated | title | status | workflow | assignee, dir: asc | desc } and filters { status: [...], priority: [...], due: overdue | today | this_week | none | range (+ due_from / due_to), created_from / created_to, assignee: "me" | <user id>, team: "my_teams" | <team id>, workflow_id, form_id, sla_breached: true, claimed: claimed | unclaimed, conditions: [{ variable, op, value }] (run variables; row condition operators) }. "In progress" / open work = filters { status: ["todo", "in_progress", "blocked"] } with status "all", so clearing the chip shows every status. Filters only narrow what the viewer may see. page_size (≤ 100) adds "Load more"; display "table" with columns gives header sort.',
  '- Filters: add page filters (team, workflow, date_range, user, status, form, table, text) when several widgets should follow one input; bind with { "filter": "<id>" } and give a default (date_range { preset: "30d" }, team "my_teams").',
  '- Theme-aware: leave colours to the theme and app accent (app.color only if asked or to match a brand); never put raw colours in widget styles unless the person asked for specific colours. Use icons by lucide name (Receipt, ClipboardCheck, LayoutDashboard…).',
  '- Brand: when the person names brand colours or a look, set app.brand { accent: "#rrggbb", secondary?: "#rrggbb", header?: plain | tinted | band | colored | gradient | banner | pattern | outline, header_background?: { color, gradient_from, gradient_to, gradient_direction, image_fit: cover | contain, image_position, overlay_color, overlay_opacity: 0-90, text: auto | light | dark, pattern: dots | grid | diagonal, border_width: 1-6, border_radius: none | sm | md | lg | xl }, header_height?: compact | normal | tall, banner_url?: "https://…" (or the url from apps_media_upload kind banner), density?: comfortable | compact, radius?: sm | md | lg } — buttons, tabs, KPI icons and charts follow it in light and dark mode. Leave KPI accents unset so tiles follow the brand; set metric / kpi accent only to mark meaning (green = good, rose = problems).',
  '- Colour roles (only when the person asks where colours go, e.g. "a dark navy menu", "white cards on a grey page"): app.brand.colors { <role>: "#rrggbb" | accent | secondary | neutral | { light, dark? }, text roles also "auto" } — roles: header_text, header_icon, nav_bg, nav_text, nav_active_bg, nav_active_text, nav_hover_bg, page_bg, card_bg, card_border, button_bg, button_text, button_secondary, link, tab_active, focus_ring, kpi_icon, kpi_icon_bg, status_success, status_warning, status_danger, status_info, status_neutral, table_header_bg, table_header_text, table_row_hover, table_row_selected, chart: [series colours]. Set only the roles asked for (the rest follow accent / secondary); give text roles "auto" so they stay readable; dark values are derived when left out.',
  '- Page header pattern: page_header (w 8) with an actions widget (w 4, align end) on the same row gives a title, description and the page\'s primary buttons; pages outside the menu (record / detail pages) show a breadcrumb back automatically.',
  '- Roles: audience entries are viewers (read-only: they never see submit / start / claim buttons) or contributors (may use the buttons, within their own permissions). Requesters who submit need contributor; managers who approve need contributor; leadership dashboards need viewer. Pages for one group: min_role or a button visibility { app_roles }.',
  '- Accessible: give every data widget a clear title, buttons short verb labels ("New claim"), headings in sentence case; never rely on colour alone.',
  '- Forms with parameters: pass them with params { <name>: { from: "system", key: "user_email" } | { from: "filter", filter } | { from: "static", value } | { from: "event", key } }.',
  '- Rules (apps_rule_types): only when the person asks for behaviour ("when a row is clicked open the claim in a panel"). Navigation, filters and buttons usually need no rules. Declare every variable a rule reads ({{var.x}}) in the page\'s or app\'s variables; a variable a rule stores into (set_variable, output.var) that you did not declare is declared for you (page rules: on the page; app rules: on the app) and the plan says so. To keep part of an action\'s result use output { var, path, columns: { name: "path.in.item" } } (an API list → a list variable of those columns).',
  '- Button rules: what a button does beyond its own action is a page rule { when: { type: "button_click", widget: "<actions widget id>", button: <index of the button, 0-based> }, then: [...] } (button: null = any button of the widget). For a button that only runs rules use action { kind: "run_rules" }. The builder shows each button\'s rules under it ("When it is clicked", Edit in Rules) and edits them only in the Rules dialog. A start_workflow button with inputs / prompt / on_result (its steps on the button) still works and is equivalent; the builder lists it read-only in Rules and can move it into a rule. Rules name buttons by position: when you reorder or remove buttons in a spec, update the rules\' button indexes too.',
  '- API references as data (Firestore and other connectors — the data stays in the source system, nothing is copied): data_grid / table_view (kind reference) / filtered_list / record_card / card_view take source "reference" with reference_id (apps_search kind reference; read references only — list / get / query / count; a reference that writes is refused), reference_inputs (the reference\'s declared inputs), results_path (where the rows / the record are in the response, e.g. "rows" for Firestore Query Collection, "" for Read Document), cache_ttl_s (default 60; widgets, lookups and cards asking the same reference with the same inputs share one call and one cached answer; after the TTL the last answer shows while it refreshes; Refresh and refreshes after actions always read fresh), allow_viewers (viewers without integration access; needs Manage references). max_rows (Row limit): the rows one read keeps — default the reference\'s own row limit (a custom reference\'s max_rows, default 1,000; 1,000 for other references); a widget may only ask for fewer than the reference\'s limit, and nothing reads more than the workspace ceiling (references.max_rows_ceiling, default 50,000). For a chart or number over a long period with many rows, raise the reference\'s Row limit (references_update request_config.custom.max_rows, plus page_size or follow_pages) — and the reference\'s own limit input when it has one; a widget that stopped at a limit says which one to raise ("Showing the first N rows: raise the row limit on the reference …"); a "latest N" widget (the 20 newest rows) sets its own max_rows to N, so the read stops there without paging further and shows no note. Charts: max_groups up to 60 (field / status groups; the rest become Other); time charts show up to 366 buckets (the newest: 90 daily points, a year of days); a longer period says so on the chart — pick a longer interval. Grids: columns (field paths), formats { <field>: { label, width, format: text | number | currency | percent | date | datetime | relative ("3 h ago", full time on hover) | badge (tones { value: neutral | info | success | warning | danger | accent }, icons { value: lucide name }) | link | email | phone | image, time_zone } }, search (a text filter: { filter: "q" }) over search_fields, sort / sort_dir, page_size, row_detail (a drawer with every field), zebra. Paging: the response (up to the row limit) is searched / sorted / paged in memory; to page on the server map {{page.size}} / {{page.cursor}} / {{page.offset}} / {{page.sort}} / {{page.q}} in reference_inputs (Firestore Query Collection: page_size "{{page.size}}", start_after "{{page.cursor}}"; its next_cursor is read automatically — next_cursor_path to change it). Numbers: metric / kpi / goal / gauge with source "reference" and aggregate "value" + field (a number in a one-record response: Firestore Count / Sum / Average Documents → field "count" or "values.<alias>") or aggregate "count" (rows) / "sum" / "avg" (of field). Charts: chart with source "reference", group_by "field" + field (status, topic), aggregate count / sum / avg (value_field), or group_by "time" with date_field.',
  '- reference_inputs values: text with tokens ({{me_email}}, {{filter.ticket}} or {{filter:ticket}}, {{var.user_id}}, {{param.x}}), a binding { "filter": "period", "part": "from" | "to", "as": "timestamp" | "iso" | "date" | "number" | "boolean" } (also { "var": "x" }), or a where list built from filters: { "build": [ { "field": "status", "op": "in", "from": { "filter": "status" } }, { "field": "createdAt", "op": ">=", "from": { "filter": "period", "part": "from" } }, { "field": "createdAt", "op": "<=", "from": { "filter": "period", "part": "to" } }, { "field": "priority", "op": "==", "from": { "filter": "priority" } } ] } — sent as JSON [{ field, op, value }] (Firestore where); a clause whose filter is empty is dropped; in / not-in split a comma-joined value; a date part is sent as a Firestore timestamp unless "as" says otherwise. Multi-select page filter: { id: "status", kind: "text", label: "Status", options: ["open", "in_progress", "resolved", "closed"], multiple: true, colors: { open: "info", in_progress: "warning", resolved: "success", closed: "neutral" }, default: "open,in_progress" }.',
  '- Record pages: a list widget\'s on_click { open_page: "ticket", filters: { ticket: "{{event.row._id}}", user: "{{event.row.userId}}" } } (any clickable widget; writes the page rule click-<widget>; on_click: null removes it) opens a page whose filters (id ticket, kind text, hidden: true — not shown in the filter bar, still set by on_click / open_page / ?f.ticket= and bindable) the record widgets read: record_details (source reference, e.g. Firestore Read Document with document_path "support_tickets/{{filter.ticket}}"; sections [{ title, columns, fields: [{ key, label, format, copy }] }], title_field, badge_field, publish { user_id: "userId" } → page variables other widgets bind to with {{var.user_id}} — declare them in the page variables), conversation (a thread: results_path to the messages list, sender_field, role_field + sides { support: "right", customer: "left" } — or self_field "senderId" + self_value "{{filter.owner}}" / "{{me_id}}" (that sender on the right), time_field, body_field (HTML becomes plain text), attachments_field, lead { body_field: "description", sender_field, time_field, role: "customer" } (the opening message from the record the messages belong to, shown first); mode "timeline" for history: title_field, icon_field + icons, details_field — see the timeline look below), related lists (data_grid over another reference with inputs bound to {{var.user_id}}), UserTasks history (recent { source: "runs", workflow_id, run_variable: "ticket_id", run_value: { filter: "ticket" } } and task_list { scope: "all", status: "all", run_variable, run_value }) and action buttons: actions { buttons: [{ label: "Reply", action: { kind: "start_workflow", workflow_id, inputs: { ticket_id: "{{filter.ticket}}", action: "reply", reply_text: "{{prompt.reply_text}}" }, prompt: { title: "Reply to the customer", fields: [{ name: "reply_text", label: "Reply", kind: "textarea", required: true }] }, success_message: "Reply sent" } }] } — starts at once (contributors), then a toast and the page refreshes. Rules also have a "prompt" action ({{prompt.<field>}}).',
  '- Filtering API rows the API cannot filter: reference_where [{ field: "kind", op: "==", from: { filter: "kind" } }, { field: "createdAt", op: ">=", from: { filter: "period", part: "from" } }] on any widget over a reference is applied to the returned rows in memory (≤ 1,000 rows; dates compare as dates: ISO, epoch ms, Firestore timestamps) — for callables with no filter inputs. In a built where list, a clause with apply: "memory" is not sent (filter combinations that need an index); a read the source refuses for a missing index is retried once with every built clause in memory, and the grid notes it.',
  '- Joins and computed columns on a data_grid over a reference: lookups [{ column: "host_name", label: "Host", reference_id: "<users list or Read Document reference>", key_field: "hostId", field: "displayName" }] joins another reference by key — read once and matched on match_field (default id), or read per key when an input uses {{key}} (reference_inputs { document_path: "users/{{key}}" }, ≤ 50 keys a page); aggregate count | sum | avg | min | max (field = the summed field, match_field = the key in the other rows) gives per-row related counts ("bookings": count of bookings where hostId = the row\'s id). computed [{ column: "conversion", label: "Conversion %", expression: "{{=ROUND(bookings / views * 100, 1)}}" }] works out a column from the row and its lookups. Both are ordinary columns for formats, search and sort (per-key lookups: the page shown).',
  '- HTML from an API (email template / campaign preview): a record_details field { key: "html", format: "html" } renders it in a sandboxed frame (no scripts, opaque origin, CSP; cleaned first; up to 300,000 characters); in grids / cards an html field shows its text.',
  '- Ratios: metric / kpi / goal / gauge ratio_of { aggregate: "sum", field: "recipientCount" } shows aggregate(field) ÷ that over the same rows (format "percent" → ×100), or over another reference\'s rows with ratio_of.reference_id + reference_inputs (+ reference_where). Division by zero: empty.',
  '- Export: data_grid export: true adds Export (CSV / Excel of every row shown — search, filters, sort; tables ≤ 5,000 rows, references their read limits; audited).',
  '- Amounts in cents: a currency / number format { format: "currency", currency: "USD", minor_units: true } and metric / kpi / goal / gauge minor_units: true show values ÷ 100 (1999 → $19.99).',
  '- Prompt field kinds: text, textarea, number, date, datetime, select (options), multi_select (options; comma-joined), toggle ("true" / "false"), reference { options_reference: { reference_id, reference_inputs: { prefix: "{{page.q}}" }, results_path, value_field, label_field, description_field?, allow_viewers? }, multiple? } (a searchable picker, options read on the server for the saved field; description_field — a dotted path such as email — is a muted second line under each label that tells apart people with the same name, shown instead of the raw value), list { columns: [{ name, label, kind: text|number|date|toggle|select, options? }], max_rows } → JSON rows typed per column (number → number, toggle → true / false, date → YYYY-MM-DD; FROM_JSON in the workflow), address { address: { connector_id (a google_maps / azure_maps connector: connectors_list), countries? ["US"], allow_manual? (default true) } } (Address autocomplete: suggestions from the map connector of the SAVED field, read on the server — the key never reaches the browser; {{prompt.<name>}} = the formatted address, {{prompt.<name>_address}} = the picked address { formatted, line1, line2, city, region, postcode, country, country_code, lat, lng, place_id } — e.g. latitude: "{{prompt.location_address.lat}}"; null when typed by hand). The Input widget takes kind address too (address { connector_id, countries? }; the variable gets the formatted address, a declared <variable>_address variable the picked address).',
  '- Prompt email preview (before an action sends an email): a prompt (button / row action start_workflow, rule prompt) takes preview { kind: "email", label?: "Preview", required?: true (Send stays disabled until the current values were previewed), and EITHER reference_id + reference_inputs (text with {{prompt.<field>}} — {{prompt.<field>|json}} for a JSON string literal (quotes / newlines escaped) —, {{row.<key>}} — the clicked row of a row action, {{page.<filter>}} / {{filter.<id>}}, {{var.<name>}}, {{me_email}}) + results_path? + html_field (required) + subject_field? / text_field? / to_field? / from_field? + allow_viewers? — the reference renders the email from the prompt values and must be a READ (one that writes is refused: use e.g. Firebase "Call Callable Function (Read)") — OR template { subject, html, text? } rendered on the server with the email template rules ({{prompt.x}}, {{row.x}}, {{filter.x}} escaped; {{{prompt.x}}} raw, sanitised) }. The person fills the prompt → Preview (the email in a sandboxed frame: From, To, subject, preheader, desktop / mobile, light / dark, HTML / plain text) → Back to edit, or Send. The preview is read on the server for the prompt SAVED on the page (with the same rules as the prompt\'s reference pickers); nothing is sent until Send. E.g. prompt { title: "Send campaign", fields: [{ name: "subject", label: "Subject", required: true }, { name: "body", label: "Message", kind: "textarea" }], preview: { kind: "email", required: true, reference_id: "<Email preview reference>", reference_inputs: { subject: "{{prompt.subject}}", body: "{{prompt.body}}" }, html_field: "html", subject_field: "subject", text_field: "text" }, submit_label: "Send" }.',
  '- File uploads in prompts: a start_workflow button prompt field { name: "photos", kind: "file", files?: { max_files, max_file_mb, types: ["images"], camera }, default?: "{{row.imageUrls}}" } uploads to that workflow\'s start — it needs an Attachments start input with the SAME name (its types / size / count rules are enforced on the server and the files are bound to the run when it starts); pass {{prompt.photos}} (file ids) to that input. Existing files in default (https URLs) show as removable thumbnails; the kept ones are {{prompt.photos_kept}} (JSON list); kept files count toward max_files, so with five kept of max_files 5 a sixth can\'t be uploaded until one is removed. The workflow can then copy the files to any storage connector (e.g. Firebase Upload File) — or give the field a destination and skip the copy step: destination: { kind: "reference", reference_id: "<upload reference, e.g. Firebase Storage Upload File>", file_input: "file" (its input that takes the file), inputs?: { path: "class_images/{{uuid}}-{{file.name}}" } ({{file.name|ext|mime|size|id}}, {{uuid}}, {{index}}, {{prompt.x}}), url_path: "downloadUrl" } — on Save the server sends each file the person uploaded to that reference (from the saved config; contributors, with access to its integration; audited) and {{prompt.photos}} becomes the JSON list of URLs (kept ones first; the upload ids stay in {{prompt.photos_files}}). The Attachments start input of the same name is still where the files upload first (its rules apply).',
  '- Rich text: prompt field / input widget kind "rich_text" (the forms\' toolbar editor) with output "html" (sanitised, default) | "markdown", toolbar basic | full, tokens (merge-tag chips inserted at the cursor) and max_length (counts the text, not the markup). The server sanitises prompt HTML again before a workflow gets it. Form fields already have type rich_text.',
  '- Prompt extras: up to 30 fields, grouped with sections: [{ title, description?, fields: ["name", …] }] and layout "sections" (one dialog) or "steps" (Next / Back, each step checked); field width: "half" puts two short fields side by side; help: a muted line; select / multi_select option_labels { hosts_no_bank: "Hosts without a bank account" } (people see the label, the workflow gets the value); text / textarea max_length (live counter, Continue blocked over it, checked again on the server) + show_counter; tokens: [{ token: "{{className}}", label: "Class name" }] chips insert at the cursor; kind color (options = #hex swatches, allow_custom) and kind icon (options = icon names, else any icon, searchable). A reference picker over plain values: options_reference value_field "." (each item is the value and label) and results_paths: ["row.hostTopics"] merged after results_path (duplicates dropped). A field shows only while other fields hold: show_if: { conditions: [{ column: "prompt.type", operator: "eq", value: "streak" }] } (a hidden field isn\'t sent and, if required, doesn\'t block); disable_if: read-only while they hold. Token chips from a reference that follow other values: tokens_reference: { reference_id (a READ), reference_inputs: { events: "{{prompt.events}}" }, results_path: "variables", token_field: "name", label_field?: "label" } (wrapped in {{ }} unless already). Rich text fields (prompt rich_text, Input widget rich_text) for another renderer: output: "markdown" with markdown: { escape: false (first_name stays as typed), underline: "++" (++text++), color: "{name}…{/}" ({teal}text{/}) }, colors: [{ name: "teal", hex: "#2D5D60" }, …] (a colour button; stored as the name, never a style) and tables: true (a table button; Markdown pipe tables "Class | Date\n-- | --\n…"); sanitising unchanged (only these names / simple tables are added, only for such a field). A text preview (a webhook payload): prompt preview: { kind: "text", reference_id, reference_inputs: { event: "{{prompt.events}}", template: "{{prompt.template}}" }, body_field: "rendered", status_field: "validJson", status_labels: { true: "Valid JSON", false: "Not valid JSON" }, trigger: "live" (a pane under the fields, refreshed as values change) | "button" }.',
  '- Value labels: column / field formats take labels { under_review: "Under review" } (badge, text) and format "boolean" (Yes / No with icons; labels { true: "Verified", false: "Not yet" }); page filters with options take option_labels { true: "Yes", false: "No" } (the value is unchanged).',
  '- QR codes: format "qr" on a grid column or record_details field shows the value as a QR code (click: large, SVG / PNG download).',
  '- Lists of images / files: record_details field format "gallery" (thumbnails + viewer + open all) or "links" (each item a link chip) for array fields of URLs or { url | downloadUrl, name } (https / same-site only) — no fixed photoUrls.0 / .1 fields.',
  '- Pages of another app: open_page (buttons, row actions, on_click, on_result, rule navigate / open_target) takes app: "<other app slug>" — it opens there with the filters, with the viewer\'s own access to that app (no access: they are told so there).',
  '- Lists / records from a record page: record_details publish values may be { path, as: "value" | "list" | "record" } (path "." = the whole record) instead of a path (display text), into list / record page variables; app expressions keep a row or rows (FIND_WHERE without a return field, FILTER_WHERE) for set_variable into a record / list variable.',
  '- Per-row time zones: a datetime format { format: "datetime", time_zone_field: "timeZone" } shows each row / record in the zone its own field names, with the zone\'s short name (show_zone), falling back to time_zone. Expressions: FORMAT_DATE(ts, "YYYY-MM-DD HH:mm zzz", zone) and FROM_LOCAL_TIME("2026-12-05 18:30", zone) → ISO UTC (e.g. button inputs {{=FROM_LOCAL_TIME(prompt.start, var.class_zone)}}).',
  '- Grid row actions: data_grid row_actions [{ label: "Refund", inline: true (a button on every row; else on the selected rows), show_if { conditions: [{ column: "row.status", operator: "eq", value: "paid" }] }, confirm { title }, action: { kind: "start_workflow", workflow_id, inputs: { payment_id: "{{row._id}}" }, prompt?, success_message } | { kind: "open_page", page_slug, filters: { booking: "{{row._id}}" } } }] — without action the page\'s row_action rules run. Reacting to a run\'s result (buttons and row actions that start a workflow): on_result [{ when: { conditions: [{ column: "result_code", operator: "eq", value: "over_capacity" }] }, confirm: { title: "Class is full", message: "Go over capacity?" }, rerun_inputs: { confirmOverCapacity: "true" } } | { when, message, tone } | { when, open_page: { page_slug, filters } } | { when: { conditions: [{ column: "status", operator: "eq", value: "completed" }] }, reveal: { variable: "api_key" (a sensitive workflow variable or output), title?, message?, snippet? ("Authorization: Bearer {{value}}"), copy_label? } } (shows the run\'s one-time secret once to the person who clicked; the value is never a result variable)] — the run is awaited and the named result variables read back (columns: result_code, status, or result.<name>). In rules: any action takes when (conditions, can read {{result.*}}) and start_workflow takes wait + result_variables.',
  '- Workflow task actions (act on the workflow task a record is waiting on — lib/tasks/task-action-config.ts): a button / row action { kind: "task_action", operation: "complete" | "claim" | "reassign", target: { by: "record", workflow_id, step?: "<User Task node id>", variable: "ticket_id" (the run variable that links the run to the record: a start input, or row_id for runs a data table trigger started), value: "{{filter.ticket}}" (row actions: "{{row.id}}") } | { by: "task_id", task_id: "{{event.row.id}}", workflow_id?, step? }, outcome: "Close" (complete: one of the step\'s outcomes; a template is allowed), comment?: "{{prompt.resolution}}" (the outcome note; claim / reassign: the reason), values?: { <task field key>: "<template>" } (only fields the task declares, not read-only; typed on the server — numbers, true / false, lists), assign_to? (reassign: user id or email), claim_first?: true (claim an unassigned team task first), on_behalf?: true + on_behalf_note? (managers act for the assignee, recorded), if_none?: "message" (default: a toast, the rule goes on) | "ignore" | "fail" (the error path runs), none_message?, prompt?, success_message?, refresh? } — in rules the same config as action { type: "task_action", … } (its result: { status: completed | waiting | claimed | assigned | not_found, found, task_id, outcome, run_id } for when / {{result.*}}); in the Rules builder it sits beside Start a workflow under "Workflow". It runs on the server AS THE VIEWER through the task screen\'s service and checks (tasks.complete; only the assignee or their team, a manager on behalf, or a workflow manager may act; viewers never); the app lends no rights. Of several open tasks the viewer\'s own is acted on first, then their team\'s, then the oldest. E.g. support ticket page: { label: "Close ticket", action: { kind: "task_action", operation: "complete", target: { by: "record", workflow_id: "<new support ticket workflow id>", step: "resolve", variable: "ticket_id", value: "{{filter.ticket}}" }, outcome: "Close", comment: "{{prompt.resolution}}", values: { resolution: "{{prompt.resolution}}" }, prompt: { title: "Close the ticket", fields: [{ name: "resolution", label: "Resolution", kind: "textarea", required: true }] }, success_message: "Ticket closed" } }; to ALSO update the ticket\'s own record in the same click, use a page rule on button_click: then [table_update (or start_workflow), task_action]. Forms: a bar button action { type: "task_action", task_action: { …the same config, values as {{field}} templates } } runs after the submission is stored, as the submitter.',
  '- Instant feedback (buttons, row actions, prompts and reply actions that start a workflow — lib/apps/optimistic.ts): optimistic: { insert: { widget: "tickets", row: { subject: "{{prompt.subject}}", status: "open" } } | { update: { widget: "users_grid", key: "{{row._id}}" (key_field?: "linkId" when the row key is another field), set: { status: "banned" } } } | { remove: { widget: "cl_active", key: "{{row._id}}" } } (each also a list of up to 4), vars: { t_status: "resolved" } } — shown at once in the target widgets (data_grid, table_view, card_view through its template, filtered_list, conversation, record_card, record_details fields and published values), marked pending (faded) until confirmed, then the widgets read fresh; rolled back with the run\'s result_message / error when the run fails or sets result_ok false. run: "background" (default when optimistic is set and wait isn\'t): the server starts the run and answers at once (no waiting for Firebase / push), the button is free again, the outcome arrives later (success / on_result messages, refresh, also after navigating away: the action tray toasts it and every widget on any page or app reading the same reference / table is refreshed fresh). run: "wait" or wait: true keeps waiting — needed when the next step uses the result (reveal, open_page with the created id, confirm + rerun_inputs always wait). pending_message: the toast shown at once (default "Saving…"). Rules: start_workflow takes run: "background" + optimistic + pending_message (table_create / table_update take optimistic too); trigger run_finished (event.run_id, event.status, event.ok, event.message, event.error, event.result.<variable>, when.widget / when.button = the control that started it) lets rules react when a background run ends.',
  '- Buttons that depend on the record: a button\'s show_if { match: "all"|"any", conditions: [{ column: "var.p_active", operator: "eq", value: "Yes" }] } shows it only while the conditions hold, and disable_if (+ disable_if_reason) shows it disabled — columns are value paths: var.x (e.g. a record_details publish), filter.x, param.x, sys.user.email, widget.<id>.selected; operators eq neq gt gte lt lte contains starts_with ends_with in is_set is_not_set. Use a pair for toggles: "Switch off" show_if var.p_active eq "Yes", "Switch on" show_if var.p_active neq "Yes". Presentation only: the workflow must still refuse what is not allowed.',
  '- Richer cells (data_grid formats.<col>, card_view template.fields[], record_details sections[].fields[], record_card formats): secondary: "<field>" adds a muted second line (a dotted path, lookup or computed column; secondary_format text | relative | date | datetime | number | currency | percent; searched and exported as its own column on reference grids); avatar: true (initials) or "<image url field>"; empty_text: "No reviews" instead of —; tone_rules: [{ when: { match: "all", conditions: [{ column: "row.seats", operator: "eq", value: "0" }, { column: "row.views", operator: "gte", value: "5" }] }, tone: "danger" }] (first match wins; badges take it as their colour, other formats colour the text). Compare two fields of the row with value_column: "row.maxStudents" or value: "{{row.maxStudents}}" (e.g. { column: "row.enrolledStudents", operator: "gte", value_column: "row.maxStudents" } → danger). E.g. formats: { name: { secondary: "email", avatar: "photoUrl" }, rating: { format: "number", empty_text: "No reviews" }, booked_pct: { format: "percent", tone_rules: [{ when: { conditions: [{ column: "row.booked", operator: "gt", value: "0" }] }, tone: "success" }] } }.',
  '- Missing values: reference_where and where.build clauses take op is_set / is_not_set (no value; null, missing, "" and [] count as not set; always applied to the returned rows in memory, never sent to the API) — e.g. reference_where: [{ field: "payoutDetails.mercuryRecipientId", op: "is_not_set" }] with a metric aggregate count gives "hosts without bank details".',
  '- Metric / KPI captions: caption: "{{value.allTime.countAllTime}} payments · {{value.allTime.refundedAllTime|currency}} refunded" (a line under the number; {{value}} = the number as shown, {{value.<path>}} = a field of the reference record — the object at results_path, else the first row —, {{count}}, {{sum.<field>}}, {{avg.<field>}} over the rows; |number |currency |percent |integer), caption_when: [{ if: { field: "mercury.ok", op: "==", value: false }, text: "Could not reach Mercury", tone: "danger" }] (field "value" = the number), alert: { op: ">", value: 0, accent: "rose" } turns the tile that colour only when the number meets it.',
  '- Filter display: a text filter with options takes display: chips (a chip row, single or multiple) | segmented (one value) | switch (on = the first option, off = any) and all_label ("Everything") for the chip / segment that clears it — e.g. { id: "kind", kind: "text", label: "Kind", options: ["booking", "payout"], option_labels: {…}, display: "chips", all_label: "Everything" }. A date_range filter takes presets: ["8w", "12w", "26w"] (built-in keys or N + d / w / m / y) and display: "segmented", default { preset: "12w" }; built-in calendar keys this_month, last_month, this_quarter, last_quarter, this_year, last_year (the previous calendar month / year), all; custom_range: true adds a "Custom range" segment / choice with from / to dates (value { from: "2026-02-01", to: "2026-02-28" }).',
  '- Overflow menus: an actions button with menu: true goes into one ⋮ "More" menu after the other buttons (menu_label, menu_icon on the widget; show_if / disable_if / confirm / prompt / visibility per item as for any button; style or color danger draws it red); data_grid row_actions_display: "menu" (or menu: true on an inline row action) puts the per-row actions in a ⋮ menu on each row.',
  '- Bulk once: a data_grid row action on the selected rows with bulk: "once" starts ONE run with every selected row — inputs { user_ids: "{{selected.ids}}" (a JSON list), rows: "{{selected.rows}}", expected_count: "{{selected.count}}" }, confirm { title: "Notify {{selected.count}} people?" } — instead of one run per row (bulk "each", the default).',
  '- Card view layout (all optional; without them a card looks as before): template.preset standard | image_top | image_left | image_right | overlay | avatar_list | tile | gallery | compact_row | stat (the first field as a big number); template.image_fit cover | contain, image_aspect auto | 1:1 | 4:3 | 16:9 | 3:4, image_shape rounded | square | circle, image_placeholder initials | icon | none, images "<list field>" + images_display count | strip, description_lines 1–5, fields (up to 12), field_layout list | grid | inline, badges [{ key, colors: [{ value, tone }] }] (up to 3 more), accent_key + accent_colors (a coloured edge by value); config layout grid | list | compact | carousel, columns "auto" | 1–6, gap sm | md | lg, density comfortable | compact, group_by "<field>", selection { mode: single | multi, variable: "<declared variable>" } (picked card ids), click_fields ["<key>"] (API reference cards: more keys a click carries). The whole card is the click target for card_click rules: {{event.card.title}} / subtitle / description / image / badge / footer / key / <key> / <field>_text and {{event.row.<column>}}; set the rule\'s when.widget to the card view\'s id.',
  '- Computed fields: card_view and record_details take computed: [{ column: "students", expression: "{{=CONCAT(enrolledStudents, \\" of \\", maxStudents)}}" }] (as data_grid computed columns); use the column as a field key (template.fields[].key / sections[].fields[].key / title_field, secondary …).',
  '- card_view parity with data_grid: row_actions (the data grid row-action schema: { label, icon?, style?, show_if { conditions over row.<field> / var.x / filter.x }, confirm?, action: { kind: "start_workflow", workflow_id, inputs: { card_id: "{{row.id}}" }, prompt?, result_variables?, on_result? } | { kind: "open_page", … } } — without action the page\'s row_action rules for the card view run) shown as buttons on each card or row_actions_display: "menu" (a ⋮ menu); lookups (as data grid lookups: { column, reference_id, key_field, field | aggregate, reference_inputs with {{key}} for per-key reads }) and computed fields, used as template field keys; reference_where (API reference / report / instance cards: in-memory filters, also over lookup and computed fields). E.g. gift cards: row_actions: [{ label: "Re-send", show_if: { conditions: [{ column: "row.status", operator: "neq", value: "void" }] }, action: { kind: "start_workflow", workflow_id, inputs: { card_id: "{{row.id}}" } } }], row_actions_display: "menu". Also export: true (CSV / Excel of every card shown — id, title, subtitle, description, badge, fields as shown, footer; data tables up to 5,000, other sources what one read keeps; audited) and row_detail: true (clicking a card opens a drawer with every field when no click-through or rule uses the click).',
  '- Icons: any lucide icon by PascalCase name, an uploaded icon (svg:<id>), or a Material icon "material:<name>" (Material Symbols rounded — school, star, workspace_premium … — plus classic Material Icons names Flutter uses: emoji_events, card_giftcard …; drawn from the app\'s own icon file, no CDN), anywhere an icon goes (widgets, menus, formats.<col>.icons value maps). A prompt icon field takes icon_set: "material" (a searchable Material grid; the value is the bare name, e.g. "school"). Field formats icon (the value names an icon; icon_set: "material" for bare Material names) and color (a #rrggbb swatch) on grid columns, card fields and record details.',
  '- Smaller options: row actions (data_grid / card_view) take disable_if (shown but disabled) and show_if over row.<field> and the page\'s var.x / filter.x — the selected-rows bar checks them over the page\'s values (e.g. disable_if: { match: "any", conditions: [{ column: "var.push_title", operator: "is_not_set" }] }); a page filter takes show_if: { conditions: [{ column: "filter.audience", operator: "eq", value: "class" }] } (hidden, it keeps its value); up to 16 page filters; options_reference takes exclude_blank: true (no blank / punctuation-only options such as ", ") and exclude: ["Unknown"]; metric captions count a list with {{value.hosts.length}} or {{value.hosts|count}}; reference_inputs insert a value as a JSON literal with |json ({"body": {{var.body|json}}, "ids": {{filter:people|json}}}); FORMAT_DATE tokens D (day, no padding), h / hh (12-hour), a / A (am / AM), [text] kept as written — FORMAT_DATE(at, "D MMM YYYY, h:mm a", "America/Denver") → "3 Dec 2026, 4:05 pm".',
  '- Hidden helper columns: data_grid (API reference) computed[] and lookups[] take hidden: true — not a visible column (unless columns lists it), but still read by secondary, tone_rules, sort, search and row actions ({{row.<column>}}). E.g. computed: [{ column: "venue_line", expression: "{{locationName}} · {{location}}", hidden: true }] + formats: { title: { secondary: "venue_line" } }.',
  '- Sort presets: data_grid / card_view sort_presets: [{ value: "views", label: "Most viewed", sort: [{ field: "views", dir: "desc" }] }, { value: "unbooked", label: "Seen but never booked", sort: [{ field: "seats", dir: "asc" }, { field: "views", dir: "desc", nulls: "last" }] }] + sort_filter: "sort" (a text page filter whose options are the preset values, option_labels their labels; no value = the first preset). API reference / report rows sort by every key; data tables by the first; a grid header click still wins.',
  '- Several measures in one chart: chart { chart: "stacked_bar", group_by: "time", interval: "day", date_field: "day", value_fields: [{ field: "web", label: "Web" }, { field: "mobile", label: "App" }], summary: "{{sum.total}} views · {{sum.web}} web, {{sum.mobile}} app", highlight_partial: true } — each field summed per group (aggregate avg: averaged) as its own stacked series; summary is a line over the charted rows ({{count}}, {{sum.<field>|currency}}, {{avg.<field>}}); highlight_partial fades the day / week / month still in progress.',
  '- Reference pickers outside prompts: a text page filter takes options_reference (the prompt picker: reference_id, reference_inputs with {{page.q}}, results_path, value_field ("." for plain values), label_field, description_field, results_paths) and multiple — a searchable pill ("3 selected", Clear) whose value is the picked values comma-joined; bind it into a reference input as a list with { filter: "people", as: "json_list" } (→ ["a","b"]). An input widget takes kind "reference" with options_reference / multiple (sets its variable), and text / textarea inputs take max_length (+ show_counter).',
  '- Activity timeline over several references: conversation { mode: "timeline", sources: [{ reference_id, reference_inputs, results_path, label?: "Bookings", time_field: "bookedAt", title: "{{=IF(EQ(status, \\"cancelled\\"), \\"Cancelled \\", \\"Booked \\")}}{{className}}", details?, icon: "CalendarDays" (or icon_field + icons), on_click: { open_page: "booking", app: "northwind-classes", filters: { booking: "{{item._id}}" } } }, { …tickets… }], limit: 20 } — every source read with the viewer\'s access, merged newest first; items open their page.',
  '- Refresh: the app header has a Refresh button (every widget on the page — tabs, drawers, open panels — reads again past the API reference cache); hide it with app.nav { show_refresh: false }. Rules can react with when { type: "page_refreshed" } ({{event.page}}, {{event.at}}), e.g. reset a variable or show a message after a refresh.',
  '- Timeline look (conversation mode "timeline", and each of its sources): title_labels { class_deactivated: "Class withdrawn", host_payment_recorded: "Payment recorded" } (value → title, case-insensitive; `labels` is accepted too), humanise (default true: a value without a label reads as words — class_deactivated → "Class deactivated"; false keeps it raw), icon_field + icons { user_deleted: "Trash2", email_template_saved: "Mail" } (any lucide icon by its PascalCase name; values without one get an icon from their words, else a dot), tones { host_payment_recorded: "success", user_deleted: "danger" } (dot colour per value of tone_field, default icon_field, else the title value: neutral | info | success | warning | danger | accent; tone sets the colour of the rest), group_by_date: true (Today / Yesterday / date headings; times then read 14:05). The list scrolls inside the widget (its height) with faded edges, details clamp to 2–3 lines with More, and spacing follows the app density.',
  '- Composer (a draft with a live preview): { type: "composer", w: 12, h: 9, config: { fields: [{ variable: "subject", kind: "text", label: "Subject", max_length: 150 }, { variable: "body", kind: "rich_text", label: "Message", output: "html", tokens: [{ token: "{{firstName}}", label: "First name" }] }], starters?: [{ label: "Class reminder", values: { subject: "…", body: "…" } }], persist?: true, preview: { kind: "html" | "text" | "push" | "sms", reference_id: "<READ reference that renders it>", reference_inputs: { subject: "{{var.subject}}", body: "{{var.body}}" }, results_path?, html_field?, subject_field?, text_field?, title_field?, body_field? } } } — declare the variables on the page; each field sets its variable when committed and the preview re-reads (full values, up to 20,000 characters); send it with an actions button { action: { kind: "start_workflow", inputs: { subject: "{{var.subject}}", body: "{{var.body}}" }, confirm } }. Without a reference the preview is drawn from the draft as you type (no API call): preview: { kind: "push" | "sms" | "text", title_from: "push_title", body_from: "push_message", text_from?, subject_from?, app_name?: "Northwind", icon? } (rich text shows as plain text). A starter can also set page filters: { label, values, filters: { audience: "hosts_no_bank" } }.',
  '- Conversation reply box (mode chat): conversation { …, reply: { placeholder: "Write a reply…", input: "text" | "rich_text", max_length: 4000, show_counter?, attachments?: { input: "attachments" (the Send workflow\'s Attachments input), max_files? }, send_label: "Send", send_on_enter: true (Enter sends, Shift+Enter a new line), action: { kind: "start_workflow", workflow_id, inputs: { ticket_id: "{{filter.ticket}}", action: "reply", reply_text: "{{reply.text}}", actor_email: "{{sys.user.email}}" } } (or { kind: "table_create", table_id, values }), extra_actions: [{ label: "Reply and resolve", icon?, action: { …inputs with action: "reply_resolve" }, success_message?, show_if? }] (≤ 3; extra_display "menu" (split Send) | "buttons"), show_if / disable_if (+ disable_if_reason) over page values, e.g. { conditions: [{ column: "var.t_status", operator: "neq", value: "closed" }] }, success_message?, on_result: { result_variables?, failed_when?: { match, conditions: [{ column: "result.result_ok", operator: "neq", value: "true" }] }, failure_message?, refresh: "widget" | "page" | "none" }, optimistic: true, run?: "background" | "wait" } } — a box at the bottom of the thread; tokens {{reply.text}} (plain text), {{reply.html}} (sanitised HTML), {{reply.files}} (uploaded file ids, comma-joined) besides {{filter.x}} / {{var.x}} / {{sys.user.*}}. Governed like a start_workflow button: contributors and editors only (hidden for viewers and people who can\'t start the workflow), the server runs only the saved action (derived page rule rep-<widget>-<n>, trigger reply_sent), checks max_length and sanitises HTML. Optimistic: the message shows as "Sending…", the thread is read fresh after the run; a failed run or failed_when keeps the draft. While optimistic the run goes to the background by default (run: "wait" to hold the box until it ends): the box frees at once for the next reply. A reply action may carry its own optimistic changes (action.optimistic, e.g. { update: { widget: "ticket_details", key: "{{filter.ticket}}", set: { status: "resolved" } } } on "Reply and resolve"). Replaces Reply buttons with a prompt.',
  '- Report widgets: report_widget { report_id (apps_search kind report), widget_id (a summary chart id from the report\'s config.charts, or "@main" for its main chart / table), filters? } draws one widget of a saved report with the report\'s own renderer, run with each viewer\'s own report access (a viewer who can\'t open the report sees "no longer available"; never its name or data). filters: { mode: "all" (the report\'s saved filters, default) | "filtered", conditions: [{ field (a report column), operator (eq, neq, gt, gte, lt, lte, like, ilike, in, is_null, is_not_null), value }], viewer_override? }. value kinds: { kind: "static", value } (a value or a list), { kind: "me", attr: "id" | "email" | "name" | "teams" } (the logged-in user; teams = the field holds one of my teams), { kind: "date", relative: "today" | "yesterday" | "this_week" | "this_month" | "this_quarter" | "this_year" | … } or { kind: "date", days_ago: N } or { kind: "date", date: "YYYY-MM-DD" }, { kind: "range", relative | last_days: N | from, to }, { kind: "binding", filter: "<page filter id>" | "var.x" | "param.x" } (an empty bound value is skipped). Conditions are ANDed onto the report\'s filters (they only narrow), resolved on the server in the viewer\'s time zone. Refresh re-runs it.',
  '- Empty states: data_grid / card_view / filtered_list / table_view / record_details / conversation take empty { title?, text?, filtered_text? (while a filter or the search is set), icon?, action? (one Buttons-widget button, e.g. { label: "Create your first ad", icon: "Plus", action: { kind: "start_workflow", workflow_id, prompt } }) } — e.g. empty: { title: "No promo codes yet", filtered_text: "No codes match your filters" }. Without it the built-in message shows.',
  '- Controls and messages: an input widget { variable, kind: text | textarea | number | date | select | toggle | address (+ address { connector_id, countries? }), label } is bound to a declared variable (typing sets it, rules on variable_changed react); set_control { widget, value } fills an input (its variable) or a heading / text widget; read_control { widget, output: { var } } reads one. message { text, tone, display: toast | banner | dialog, title } tells the person something (dialog waits for OK).',
  '- Custom components / plugins (web components from Extensibility → Form controls — every enabled control unless its manifest says targets: ["form"]; find them with form_controls_list target "app"; form_controls_get shows props, context and events): { type: "custom_component", w: 6, h: 5, config: { tag: "acme-org-map", version: "1.2.0", props: { <prop>: <fixed value> }, bindings: { <prop>: { from: "variable", name: "team" } | { from: "filter", filter: "region" } | { from: "system", key: "user_id" } | { from: "expression", expr: "{{var.x}}" } } (a binding wins over the fixed value), context_map: { <context name>: <value source> }, value_variable?: "<declared variable the component\'s value sets, two-way>", on_event: [{ event: "<declared event>", action: "set_variable" | "set_filter", target: "<variable | page filter id>", path?: "<dot path in the event detail>" }] } }. It runs in the same sandboxed frame as on forms (CSP, validated bridge; only the network capability); every declared event also raises the rule trigger component_event (when: { type: "component_event", widget, event? }; {{event.name}}, {{event.detail.<key>}}, {{event.value}}). Missing or disabled components show a note, never break the page.',
].join('\n')

/** A worked example (ids are placeholders: look the real ones up with apps_search). */
export const APP_SPEC_EXAMPLE = {
  app: { name: 'Expense desk', subtitle: 'Claims for the finance team', icon: 'Receipt', nav: { style: 'tabs' } },
  pages: [
    {
      title: 'Home', icon: 'House',
      widgets: [
        { type: 'actions', w: 12, h: 2, config: { buttons: [{ label: 'New claim', icon: 'Plus', action: { kind: 'new_submission', form_id: '<expense claim form id>', open: 'drawer' } }, { label: 'Approvals', icon: 'ClipboardCheck', style: 'secondary', visibility: { app_roles: ['contributor', 'editor'] }, action: { kind: 'open_page', page_slug: 'approvals' } }] } },
        { type: 'kpi', title: 'Claims this month', w: 4, h: 3, config: { source: 'submissions', form_id: '<expense claim form id>', date_range: { preset: 'this_month' } } },
        { type: 'my_submissions', title: 'My claims', w: 8, max_h: 8, config: { form_id: '<expense claim form id>' } },
      ],
    },
    {
      title: 'Approvals', icon: 'ClipboardCheck', min_role: 'contributor',
      filters: [{ id: 'period', kind: 'date_range', label: 'Period', default: { preset: '30d' } }],
      widgets: [
        { type: 'task_list', title: 'Waiting for my approval', w: 7, max_h: 10, config: { scope: 'queue', workflow_id: '<expense approval workflow id>' } },
        { type: 'sla', title: 'Approval SLA', w: 5, h: 5, config: { workflow_id: '<expense approval workflow id>' } },
        { type: 'sla_trend', title: 'SLA over time', w: 12, h: 7, config: { workflow_id: '<expense approval workflow id>', date_range: { filter: 'period' } } },
      ],
    },
  ],
  audience: [{ type: 'team', id: '<finance team id>', role: 'contributor' }],
}

/** A short outline of an app and its open page (the Agent's context in the builder / on an app page). */
export function appOutline(app: { id: string; slug: string; name: string; pages: ReadonlyArray<{ slug: string; title: string; hidden?: boolean }> }, page: { slug: string; title: string; filters: ReadonlyArray<{ id: string; kind: string }>; layout: { widgets: readonly AppWidget[] } } | null, editing = false): string {
  const pages = app.pages.map((p) => `${p.title} (/${p.slug}${p.hidden ? ', hidden' : ''})`).join(', ')
  const lines = [`App “${app.name}” (app_id ${app.id}, slug ${app.slug})${editing ? ' — open in the builder' : ''}. Pages: ${pages || 'none'}.`]
  if (page) {
    lines.push(`Open page: “${page.title}” (page "${page.slug}")${page.filters.length ? `, filters: ${page.filters.map((f) => `${f.id} (${f.kind})`).join(', ')}` : ''}.`)
    lines.push(`Widgets in order: ${page.layout.widgets.slice(0, 40).map((w) => `${widgetPhrase(w)} [id ${w.id}, ${w.w}×${w.h}]`).join('; ') || 'none'}.`)
  }
  return lines.join('\n').slice(0, 3_800)
}

/**
 * A worked example over API references (a support desk on Firestore; ids are placeholders): a ticket list with
 * status chips, a period, priority and search filters, counts per status above it, and a ticket record page
 * (details, the customer, the conversation, related bookings, the UserTasks history and a Reply button).
 */
export const APP_REFERENCE_EXAMPLE = {
  app: { name: 'Support desk', icon: 'Headphones', nav: { style: 'tabs' } },
  pages: [
    {
      title: 'Tickets', icon: 'Inbox',
      filters: [
        { id: 'status', kind: 'text', label: 'Status', options: ['open', 'in_progress', 'resolved', 'closed'], multiple: true, colors: { open: 'info', in_progress: 'warning', resolved: 'success', closed: 'neutral' }, default: 'open,in_progress' },
        { id: 'period', kind: 'date_range', label: 'Created', default: { preset: '30d' } },
        { id: 'priority', kind: 'text', label: 'Priority', options: ['low', 'normal', 'high', 'urgent'] },
        { id: 'q', kind: 'text', label: 'Search' },
      ],
      widgets: [
        { type: 'kpi', title: 'Open', w: 3, config: { source: 'reference', reference_id: '<Count / Sum / Average Documents reference id>', aggregate: 'value', field: 'count', reference_inputs: { collection: 'support_tickets', where: { build: [{ field: 'status', op: '==', value: 'open' }, { field: 'createdAt', op: '>=', from: { filter: 'period', part: 'from' } }] } } } },
        { type: 'kpi', title: 'In progress', w: 3, config: { source: 'reference', reference_id: '<Count / Sum / Average Documents reference id>', aggregate: 'value', field: 'count', reference_inputs: { collection: 'support_tickets', where: { build: [{ field: 'status', op: '==', value: 'in_progress' }, { field: 'createdAt', op: '>=', from: { filter: 'period', part: 'from' } }] } } } },
        {
          id: 'tickets', type: 'data_grid', title: 'Tickets', w: 12,
          config: {
            source: 'reference', reference_id: '<Query Collection reference id>', results_path: 'rows', cache_ttl_s: 30,
            reference_inputs: {
              collection: 'support_tickets', order_by: 'createdAt desc', limit: '1000',
              where: { build: [
                { field: 'status', op: 'in', from: { filter: 'status' } },
                { field: 'createdAt', op: '>=', from: { filter: 'period', part: 'from' } },
                { field: 'createdAt', op: '<=', from: { filter: 'period', part: 'to' } },
                { field: 'priority', op: '==', from: { filter: 'priority' } },
              ] },
            },
            columns: ['ticketNumber', 'subject', 'userName', 'status', 'priority', 'createdAt'],
            formats: {
              ticketNumber: { label: '#', width: 90 },
              subject: { label: 'Subject', width: 320 },
              userName: { label: 'Customer' },
              status: { format: 'badge', tones: { open: 'info', in_progress: 'warning', resolved: 'success', closed: 'neutral' } },
              priority: { format: 'badge', tones: { urgent: 'danger', high: 'warning', normal: 'info', low: 'neutral' }, icons: { urgent: 'OctagonAlert', high: 'Flag' } },
              createdAt: { label: 'Created', format: 'relative' },
            },
            search: { filter: 'q' }, search_fields: ['subject', 'ticketNumber', 'userName', 'userEmail'], page_size: 25,
          },
          on_click: { open_page: 'ticket', filters: { ticket: '{{event.row._id}}' } },
        },
      ],
    },
    {
      title: 'Ticket', slug: 'ticket', hidden: true, icon: 'Tag',
      filters: [{ id: 'ticket', kind: 'text', label: 'Ticket' }],
      variables: [{ name: 'user_id', type: 'text' }],
      widgets: [
        { type: 'actions', w: 12, config: { buttons: [
          { label: 'Back to tickets', style: 'secondary', action: { kind: 'open_page', page_slug: 'tickets' } },
          { label: 'Close ticket', icon: 'CircleCheck', style: 'secondary', action: { kind: 'task_action', operation: 'complete', target: { by: 'record', workflow_id: '<new support ticket workflow id>', step: 'resolve', variable: 'ticket_id', value: '{{filter.ticket}}' }, outcome: 'Close', comment: '{{prompt.resolution}}', values: { resolution: '{{prompt.resolution}}' }, prompt: { title: 'Close the ticket', fields: [{ name: 'resolution', label: 'Resolution', kind: 'textarea', required: true }] }, if_none: 'message', success_message: 'Ticket closed' } },
          { label: 'Reply', icon: 'MessageSquare', action: { kind: 'start_workflow', workflow_id: '<ticket action workflow id>', inputs: { ticket_id: '{{filter.ticket}}', action: 'reply', reply_text: '{{prompt.reply_text}}' }, prompt: { title: 'Reply to the customer', fields: [{ name: 'reply_text', label: 'Reply', kind: 'textarea', required: true }] }, success_message: 'Reply sent' } },
        ] } },
        { type: 'record_details', title: 'Ticket', w: 7, config: {
          reference_id: '<Read Document reference id>', reference_inputs: { document_path: 'support_tickets/{{filter.ticket}}' }, results_path: 'data',
          title_field: 'subject', badge_field: 'status', publish: { user_id: 'userId' },
          sections: [{ title: 'Details', fields: [{ key: 'ticketNumber', label: 'Ticket', copy: true }, { key: 'priority', format: 'badge' }, { key: 'topic' }, { key: 'createdAt', label: 'Created', format: 'datetime' }, { key: 'userEmail', label: 'Email', format: 'email', copy: true }] }],
        } },
        { type: 'record_details', title: 'Customer', w: 5, config: { reference_id: '<Read Document reference id>', reference_inputs: { document_path: 'users/{{var.user_id}}' }, results_path: 'data', title_field: 'displayName', sections: [{ fields: [{ key: 'email', format: 'email' }, { key: 'phone', format: 'phone' }, { key: 'photoURL', label: 'Photo', format: 'image' }] }] } },
        { type: 'conversation', title: 'Conversation', w: 7, config: { reference_id: '<Read Document reference id>', reference_inputs: { document_path: 'support_tickets/{{filter.ticket}}' }, results_path: 'data.messages', sender_field: 'senderName', role_field: 'senderType', sides: { support: 'right', customer: 'left' }, time_field: 'createdAt', body_field: 'body' } },
        { type: 'data_grid', title: 'Bookings', w: 5, config: { source: 'reference', reference_id: '<Query Collection reference id>', results_path: 'rows', reference_inputs: { collection: 'bookings', where: { build: [{ field: 'studentId', op: '==', from: { var: 'user_id' } }] } }, columns: ['className', 'date', 'status'], formats: { status: { format: 'badge' }, date: { format: 'datetime' } }, page_size: 10 } },
        { type: 'recent', title: 'Workflow history', w: 6, config: { source: 'runs', workflow_id: '<new support ticket workflow id>', run_variable: 'ticket_id', run_value: { filter: 'ticket' } } },
        { type: 'task_list', title: 'Tasks', w: 6, config: { scope: 'all', status: 'all', run_variable: 'ticket_id', run_value: { filter: 'ticket' } } },
      ],
    },
  ],
}
