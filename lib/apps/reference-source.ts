/* eslint-disable @typescript-eslint/no-explicit-any -- widget configs are walked as free-form JSON */
import type { AppWidget, ReferenceBinding, ReferenceClause, ReferenceInputValue } from './schema'
import { resolveDateRange, type FilterValues } from './widgets'

/**
 * Widgets that read an API reference (pure, client-safe;
 * __tests__/apps-reference-widgets.test.ts): which widget / config reads
 * one, and how its reference inputs resolve to the text values the
 * reference receives (lib/services/app-reference-source.ts runs it).
 *
 * Input values (lib/apps/schema.ts referenceInputValueSchema):
 *  - text with tokens — {{me_id}}, {{me_email}}, {{filter:<id>}} (also
 *    {{filter.<id>}}), {{filter:var.x}} / param. / sys. (also {{var.x}},
 *    {{param.x}}), and the grid's paging tokens {{page.size}},
 *    {{page.offset}}, {{page.number}}, {{page.cursor}}, {{page.sort}}
 *    ("field asc|desc"), {{page.sort_field}}, {{page.sort_dir}}, {{page.q}};
 *  - a binding { filter, part?, as? } — the filter's value as is, a date
 *    range's start / end, typed (number, boolean, timestamp, iso, date);
 *  - { build: [clauses] } — a where list: each clause { field, op, value }
 *    with its value fixed or from a binding; a clause whose binding has no
 *    value is dropped, no clauses: the input is not sent. Sent as JSON
 *    (Firestore Query Collection's `where`; values typed `timestamp` as
 *    {"$timestamp": ISO}).
 */

/** Widget types that may read an API reference, and the config key that says so. */
export const REFERENCE_WIDGETS: Readonly<Record<string, 'source' | 'kind'>> = {
  card_view: 'source', data_grid: 'source', table_view: 'kind', record_card: 'source', filtered_list: 'source',
  metric: 'source', kpi: 'source', goal: 'source', gauge: 'source', chart: 'source',
}

/** Does this widget config read an API reference? */
export function readsReference(type: string, config: unknown): boolean {
  const key = REFERENCE_WIDGETS[type]
  return !!key && !!config && typeof config === 'object' && (config as Record<string, unknown>)[key] === 'reference'
}

/** The API reference a widget reads (its id when literal, the inputs, allow_viewers), or null. */
export function widgetReference(widget: Pick<AppWidget, 'type' | 'config'>): { reference_id: string | null; inputs: string; allow_viewers: boolean } | null {
  if (!readsReference(widget.type, widget.config)) return null
  const c = widget.config as Record<string, any>
  return { reference_id: typeof c.reference_id === 'string' ? c.reference_id : null, inputs: JSON.stringify(c.reference_inputs ?? {}), allow_viewers: c.allow_viewers === true }
}

/** Paging / sort / search state a grid passes to {{page.*}} tokens. */
export interface PageTokens { size?: number; offset?: number; number?: number; cursor?: string | null; sort?: string | null; dir?: 'asc' | 'desc'; q?: string | null }

/** Do the inputs page on the server ({{page.size}}, {{page.cursor}}, {{page.offset}} or {{page.number}})? */
export function pagesOnServer(inputs: Record<string, ReferenceInputValue> | null | undefined): boolean {
  return Object.values(inputs ?? {}).some((v) => typeof v === 'string' && /\{\{\s*page\.(size|cursor|offset|number)\s*\}\}/.test(v))
}
/** Do the inputs take the grid's sort / search ({{page.sort*}}, {{page.q}})? */
export const sortsOnServer = (inputs: Record<string, ReferenceInputValue> | null | undefined) => Object.values(inputs ?? {}).some((v) => typeof v === 'string' && /\{\{\s*page\.sort(_field|_dir)?\s*\}\}/.test(v))
export const searchesOnServer = (inputs: Record<string, ReferenceInputValue> | null | undefined) => Object.values(inputs ?? {}).some((v) => typeof v === 'string' && /\{\{\s*page\.q\s*\}\}/.test(v))

/** The filter keys a binding reads (a page filter id, or var. / param. / sys. keys) — the runtime sends their values. */
export function referenceBindingKeys(inputs: Record<string, ReferenceInputValue> | null | undefined): string[] {
  const out = new Set<string>()
  for (const v of Object.values(inputs ?? {})) {
    if (typeof v === 'string') { for (const m of v.matchAll(/\{\{\s*(?:filter[:.])?((?:param|var|sys)\.[A-Za-z0-9_.]{1,36}|[a-z][a-z0-9_]{0,39})\s*\}\}/g)) if (!/^(me_id|me_email)$/.test(m[1])) out.add(m[1]); continue }
    if (!v || typeof v !== 'object') continue
    if ('filter' in v) out.add(v.filter)
    if ('build' in v) for (const c of v.build) if (c.from?.filter) out.add(c.from.filter)
  }
  return [...out]
}

/**
 * Spec shorthand → the stored form: { var: "x" } / { param: "x" } / { sys: "user.id" } → { filter: "var.x" } …,
 * a clause's `from` likewise, and {{filter.x}} / {{var.x}} / {{param.x}} / {{sys.x}} → {{filter:x}} / {{filter:var.x}} ….
 */
export function normaliseReferenceInputs(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const binding = (v: any): any => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    for (const k of ['var', 'param', 'sys'] as const) {
      if (typeof v[k] === 'string' && !('filter' in v)) { const { [k]: name, ...rest } = v; return { filter: `${k}.${name}`, ...rest } }
    }
    return v
  }
  const text = (s: string) => s.replace(/\{\{\s*(?:filter\.([a-z][a-z0-9_]{0,39})|((?:param|var|sys)\.[A-Za-z0-9_.]{1,36}))\s*\}\}/g, (_m, f?: string, b?: string) => `{{filter:${f ?? b}}}`)
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) => {
    if (typeof v === 'string') return [k, text(v)]
    if (typeof v === 'number' || typeof v === 'boolean') return [k, String(v)]
    if (v && typeof v === 'object' && Array.isArray((v as any).build)) return [k, { build: (v as any).build.map((c: any) => (c && typeof c === 'object' ? { ...c, ...(c.from ? { from: binding(c.from) } : {}) } : c)) }]
    return [k, binding(v)]
  }))
}

/* ── Resolving ───────────────────────────────────────────────────────── */

export interface ResolveContext {
  userId: string | null; email: string | null; filters: FilterValues; page?: PageTokens; now?: Date
  /** Longest text value an input gets (default 400; an email preview's message body needs more). */
  maxLength?: number
}

/** One binding's value: text, a list (comma-joined text split for list ops), a typed value — or null (no value: drop). */
function bindingValue(b: ReferenceBinding, ctx: ResolveContext): string | null {
  const v = ctx.filters[b.filter]
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'string') return v
  const range = resolveDateRange(v, ctx.now)
  const at = b.part === 'to' ? (range.to ? new Date(range.to.getTime() - 1) : null) : range.from
  return at ? at.toISOString() : null
}

function typed(value: string, as: ReferenceClause['as']): unknown {
  switch (as) {
    case 'number': { const n = Number(value); return Number.isFinite(n) ? n : value }
    case 'boolean': return /^(true|yes|1)$/i.test(value)
    case 'timestamp': { const d = new Date(value); return Number.isNaN(d.getTime()) ? value : { $timestamp: d.toISOString() } }
    case 'iso': { const d = new Date(value); return Number.isNaN(d.getTime()) ? value : d.toISOString() }
    case 'date': return value.slice(0, 10)
    // A multi-select / multiple picker value ("a,b") as a JSON list.
    case 'json_list': return value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 200)
    default: return value
  }
}

const LIST_OPS = new Set(['in', 'not-in', 'array-contains-any'])

/** A where list from clauses (clauses without a value dropped); null when none is left. */
export function buildWhere(clauses: readonly ReferenceClause[], ctx: ResolveContext): Array<{ field: string; op: string; value: unknown }> | null {
  const out: Array<{ field: string; op: string; value: unknown }> = []
  for (const c of clauses) {
    const op = c.op ?? '=='
    // is_set / is_not_set need no value; bound to a filter they apply only while it has one.
    if (op === 'is_set' || op === 'is_not_set') {
      if (c.from && bindingValue(c.from, ctx) === null) continue
      out.push({ field: c.field, op, value: null })
      continue
    }
    // A date part defaults to a timestamp; other values to text.
    const as = c.as ?? c.from?.as ?? (c.from?.part ? 'timestamp' : undefined)
    if (c.from) {
      const raw = bindingValue(c.from, ctx)
      if (raw === null) continue
      if (LIST_OPS.has(op)) {
        const list = raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30)
        if (!list.length) continue
        out.push({ field: c.field, op, value: list.map((x) => typed(x, as)) })
      } else out.push({ field: c.field, op, value: typed(raw, as) })
      continue
    }
    if (c.value === undefined || c.value === null || c.value === '') continue
    const value = Array.isArray(c.value) ? c.value : typeof c.value === 'string' ? (LIST_OPS.has(op) ? c.value.split(',').map((s) => s.trim()).filter(Boolean).map((x) => typed(x, as)) : typed(c.value, as)) : c.value
    out.push({ field: c.field, op, value })
  }
  return out.length ? out : null
}

function pageToken(name: string, page: PageTokens | undefined): string {
  if (!page) return ''
  switch (name) {
    case 'size': return page.size ? String(page.size) : ''
    case 'offset': return page.offset !== undefined ? String(page.offset) : ''
    case 'number': return page.number !== undefined ? String(page.number) : ''
    case 'cursor': return page.cursor ?? ''
    case 'sort': return page.sort ? `${page.sort} ${page.dir ?? 'asc'}` : ''
    case 'sort_field': return page.sort ?? ''
    case 'sort_dir': return page.sort ? page.dir ?? 'asc' : ''
    case 'q': return page.q ?? ''
    default: return ''
  }
}

/**
 * The declared reference inputs, resolved to text (names the reference doesn't
 * declare are dropped; an input whose value resolves empty from a binding or
 * a where list is left out, so the reference's default applies).
 */
export function resolveReferenceInputs(mapping: Record<string, ReferenceInputValue>, declared: readonly string[], ctx: ResolveContext): Record<string, string> {
  const allowed = new Set(declared)
  const out: Record<string, string> = {}
  for (const [name, raw] of Object.entries(mapping ?? {})) {
    if (!allowed.has(name)) continue
    if (raw && typeof raw === 'object') {
      if ('build' in raw) {
        // is_set / is_not_set never reach an API (applied to the rows in memory: lib/apps/memory-where.ts).
        const where = buildWhere(raw.build.filter((c) => c.op !== 'is_set' && c.op !== 'is_not_set'), ctx)
        if (where) out[name] = JSON.stringify(where).slice(0, 4000)
        continue
      }
      const v = bindingValue(raw, ctx)
      if (v === null) continue
      const t = typed(v, raw.as ?? (raw.part ? 'iso' : undefined))
      out[name] = (typeof t === 'string' ? t : JSON.stringify(t)).slice(0, raw.as === 'json_list' ? Math.max(8000, ctx.maxLength ?? 0) : ctx.maxLength ?? 400)
      continue
    }
    if (typeof raw !== 'string') continue
    // {{token|json}}: the value as a JSON literal ("He said \"hi\"" with quotes, a list as a JSON array) — for inputs inside a JSON body.
    const value = raw.replace(/\{\{\s*(me_id|me_email|page\.([a-z_]+)|filter[:.]([a-z][a-z0-9_]{0,39}|(?:param|var|sys)\.[A-Za-z0-9_.]{1,36})|((?:param|var|sys)\.[A-Za-z0-9_.]{1,36}))\s*(\|\s*json\s*)?\}\}/g, (_m, token: string, pageName?: string, filterId?: string, bound?: string, json?: string) => {
      let out: unknown
      if (token === 'me_id') out = ctx.userId ?? ''
      else if (token === 'me_email') out = ctx.email ?? ''
      else if (pageName) out = pageToken(pageName, ctx.page)
      else { const v = ctx.filters[filterId ?? bound ?? '']; out = json ? (v ?? null) : typeof v === 'string' ? v : '' }
      return json ? JSON.stringify(out ?? null) : String(out)
    })
    // A value that was only tokens and resolved to nothing is not sent (the reference's default applies).
    if (!value && raw.includes('{{')) continue
    out[name] = value.slice(0, ctx.maxLength ?? 400)
  }
  return out
}

/* ── Waiting for values ──────────────────────────────────────────────── */

/** Inputs a page-size default fills (lib/reference-executor.ts): never missing. */
const DEFAULTED_INPUTS = new Set(['offset', 'skip', 'limit', 'top', 'page_size', 'max_results'])

/**
 * The reference's required inputs (no default) that the widget maps but that resolved to nothing
 * (lib/apps/reference-source.ts leaves an empty binding out). An input the widget does not map is a
 * setup mistake and still fails where it runs.
 */
export function unresolvedRequiredInputs(declared: unknown, mapping: Record<string, ReferenceInputValue>, inputs: Record<string, string>): string[] {
  const out: string[] = []
  for (const i of (Array.isArray(declared) ? declared : []) as any[]) {
    const name = String(i?.name ?? i?.key ?? '')
    if (!name || !i?.required || DEFAULTED_INPUTS.has(name)) continue
    const fallback = i.default_value ?? i.defaultValue
    if (fallback !== undefined && fallback !== null && fallback !== '') continue
    if (!Object.prototype.hasOwnProperty.call(mapping ?? {}, name)) continue
    const v = inputs[name]
    if (v === undefined || v === null || v === '') out.push(name)
  }
  return out
}

/** A widget waiting for values it needs (an unset hidden page filter, an unpublished variable): drawn as loading, never as an error. */
export type WaitingRead = { type: 'empty'; reason: string; waiting: string[] }
export function waitingFor(names: readonly string[]): WaitingRead {
  return { type: 'empty', reason: `Waiting for ${names.slice(0, 3).join(', ')}`, waiting: names.slice(0, 10) }
}
export const isWaiting = (d: unknown): d is WaitingRead => !!d && typeof d === 'object' && (d as { type?: unknown }).type === 'empty' && Array.isArray((d as { waiting?: unknown }).waiting)

/**
 * Hidden page filters (set by the page that opens this one: a record's id) that a widget's reference
 * reads — an input, a where clause built from it, or a clause applied in memory — and that have no value
 * yet. Such a widget waits rather than asking without the record (a where list would otherwise drop the
 * clause and show every record's totals; a path would read the collection's root).
 */
export function unsetHiddenFilters(
  config: { reference_id?: unknown; reference_inputs?: Record<string, ReferenceInputValue> | null; reference_where?: ReadonlyArray<{ from?: { filter?: string } | null }> | null } | null | undefined,
  filters: readonly { id: string; hidden?: boolean | null }[] | null | undefined,
  values: FilterValues,
): string[] {
  if (!config?.reference_id) return []
  const hidden = (filters ?? []).filter((f) => f.hidden && isUnset(values[f.id])).map((f) => f.id)
  if (!hidden.length) return []
  const keys = new Set(referenceBindingKeys(config.reference_inputs))
  for (const c of config.reference_where ?? []) if (c?.from?.filter) keys.add(c.from.filter)
  return hidden.filter((id) => keys.has(id))
}
const isUnset = (v: unknown) => v === null || v === undefined || v === '' || (typeof v === 'object' && !Object.values(v as object).some((x) => x !== null && x !== undefined && x !== ''))
