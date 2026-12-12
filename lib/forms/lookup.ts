/**
 * Autocomplete / lookup fields: the field type that suggests values from a
 * data table or an integration reference as the assignee types.
 *
 * The config lives on the field (`field.lookup`), so it travels with the
 * form (node config, reusable form, task metadata, manifests and packages —
 * `table_id` / `reference_id` / `integration_id` are remapped by the
 * generic id remap). At runtime the server reads the config from the TASK's
 * stored form (never from the browser) and runs only that query: the
 * configured table / reference, columns / fields and filters
 * (lib/services/form-lookup.ts).
 *
 * Stored value: the selected item's value (or an array of values when
 * `multiple`) in `task_data.<key>`, plus the selected item(s) — their
 * configured display / value / fill fields only — in `task_data.<key>_item`
 * (computed by the server on save, never taken from the client). "Fill
 * other fields" targets are filled by the server from that verified item
 * too (lib/forms/task-values.ts) — read-only targets always, editable ones
 * when left empty.
 *
 * Pure and isomorphic.
 */

import { isPlainObject } from '@/lib/utils/guards'
import { collectionAt, isCollectionPath, normalizeCollectionPath } from '@/lib/response-collections'

/**
 * table: a data table; reference: an API reference; extension: a list an
 * extension provides (ServerExtension.lookupSources — e.g. a SharePoint
 * list), queried by the provider with the same columns, filters (cascading
 * through {{task_data.<key>}} / {{form.<key>}}), sort and search as a table.
 */
export type LookupSource = 'table' | 'reference' | 'extension'

export type LookupFilterOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'is_set' | 'is_not_set'
export const LOOKUP_FILTER_OPERATORS: LookupFilterOperator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'is_set', 'is_not_set']
export const LOOKUP_FILTER_OPERATOR_LABELS: Record<LookupFilterOperator, string> = {
  eq: 'equals', neq: 'does not equal', gt: 'greater than', gte: 'at least', lt: 'less than', lte: 'at most',
  contains: 'contains', is_set: 'has a value', is_not_set: 'is empty',
}

export interface LookupFilter {
  column: string
  operator: LookupFilterOperator
  /** Fixed text, or a template: {{task_data.<key>}} (other form fields), {{task.title}}, workflow {{variables}} (resolved when the task is created). */
  value?: string
}

export interface LookupFill {
  /** Item column / field (path) to copy… */
  from: string
  /** …into this other form field. */
  to: string
}

export interface LookupConfig {
  source: LookupSource
  // ── Data table ──
  table_id?: string
  /** Columns the typed text is matched against (case-insensitive). */
  search_columns?: string[]
  /** `contains` (default) or `prefix` (starts with). */
  match?: 'contains' | 'prefix'
  /** Columns shown in a suggestion: the first is the primary text, the rest the secondary line. */
  display_columns?: string[]
  /** Column stored as the value; `row_id` (default) is the row's own id. */
  value_column?: string
  filters?: LookupFilter[]
  sort?: { column: string; direction: 'asc' | 'desc' }
  // ── Extension list (table-like: search_columns, display_columns, value_column, filters, sort) ──
  /** Extension id (manifest id). */
  extension?: string
  /** The extension's lookup source provider key (ServerExtension.lookupSources). */
  provider?: string
  /** The provider's list id (e.g. a connected SharePoint list). */
  source_id?: string
  /** What the designer calls the list ("SharePoint: Departments"). */
  source_label?: string
  // ── API reference ──
  integration_id?: string
  reference_id?: string
  /** Reference input name → template ({{search}} = the typed text, {{task_data.<key>}} = another field). */
  input_mappings?: Record<string, string>
  /** Path of the results array in the response ('' = the response itself is the array). */
  results_path?: string
  /** Item fields shown in a suggestion (first = primary). */
  display_fields?: string[]
  /** Item field stored as the value. */
  value_field?: string
  /** Wait this long after the last keystroke before calling the API (ms). */
  debounce_ms?: number
  /** Reuse a response for the same inputs for this long (seconds, 0 = no cache). */
  cache_ttl_s?: number
  // ── Both ──
  /**
   * What the person sees, as a template over item columns / fields:
   * `{{name}} ({{code}})`. Empty: the first shown column / field. The value
   * stored is still the value column / field — the label is display only
   * (kept as `<key>_label` beside the value and `<key>_item`).
   */
  label_template?: string
  /** Secondary text under each suggestion (template). Empty: the other shown columns / fields, joined. */
  description_template?: string
  /** The typed text also matches the stored value (e.g. a code typed directly). Data tables: the value column (not the row id). */
  search_value?: boolean
  max_results?: number
  min_chars?: number
  multiple?: boolean
  allow_free_text?: boolean
  fill?: LookupFill[]
  /**
   * Anonymous forms (/p/<token>): visitors who are not signed in may get
   * suggestions from this lookup — only its declared columns / fields,
   * within its filters, capped like everyone's. Off (default): an anonymous
   * visitor gets nothing from this source (lib/services/anonymous-forms.ts).
   */
  anonymous_read?: boolean
  /**
   * How the field shows: a search box with suggestions (default), or `cards`:
   * the source's records as cards to look at or pick from (one, or several
   * with `multiple`) — the same source, filters, authorisation and
   * anonymous opt-in as the search; the first max_results records load
   * without typing (min_chars is 0).
   */
  display?: 'cards'
  cards?: LookupCards
}

/** Card display of a lookup (display: "cards"): item fields for the picture, a badge and up to six more lines. */
export interface LookupCards {
  image?: string
  image_style?: 'cover' | 'avatar'
  badge?: string
  fields?: string[]
  /** Cards per row (1–4; default 2). */
  columns?: number
  /** false: display only (nothing is picked). Default true. */
  select?: boolean
}

/** One suggestion as the browser receives it. */
export interface LookupItem {
  value: string
  label: string
  /** Secondary display text (other display columns, joined). */
  description?: string
  /** The item's configured fields (display, value and fill fields only). */
  fields: Record<string, unknown>
}

export const LOOKUP_LIMITS = {
  maxResults: 50,
  defaultMaxResults: 10,
  defaultMinChars: 1,
  maxMinChars: 10,
  maxColumns: 10,
  maxFilters: 10,
  maxFill: 20,
  maxQuery: 200,
  maxSelections: 50,
  defaultDebounceMs: 300,
  maxDebounceMs: 2000,
  maxCacheTtlS: 3600,
  maxTemplate: 500,
  maxLabelTemplate: 200,
} as const

/** A data table row's own id, as a lookup column (rows read as `{ row_id, ...data }`). */
export const LOOKUP_ROW_ID = 'row_id'

/** Column keys / item field paths: plain identifiers (dotted for nested item fields). */
const COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const PATH_RE = /^[A-Za-z0-9_$-]{1,64}(?:\.[A-Za-z0-9_$-]{1,64}){0,7}$/
const FIELD_KEY_RE = /^[a-z0-9][a-z0-9_]{0,63}$/

export function isLookupColumn(value: unknown): value is string {
  return typeof value === 'string' && COLUMN_RE.test(value)
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const hasForbiddenSegment = (path: string) => path.split('.').some((segment) => FORBIDDEN_SEGMENTS.has(segment))

export function isLookupPath(value: unknown): value is string {
  return typeof value === 'string' && PATH_RE.test(value) && !hasForbiddenSegment(value)
}

/** `task_data.<key>_item` key of a lookup field. */
export function lookupItemKey(key: string): string {
  return `${key}_item`
}

function columnList(raw: unknown, valid: (v: unknown) => v is string): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const entry of raw) {
    const s = typeof entry === 'string' ? entry.trim() : ''
    if (valid(s) && !out.includes(s) && out.length < LOOKUP_LIMITS.maxColumns) out.push(s)
  }
  return out
}

function intIn(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return undefined
  return Math.min(max, Math.max(min, n))
}

function template(raw: unknown): string {
  return typeof raw === 'string' ? raw.slice(0, LOOKUP_LIMITS.maxTemplate) : raw === undefined || raw === null ? '' : String(raw).slice(0, LOOKUP_LIMITS.maxTemplate)
}

const DISPLAY_TEMPLATE_RE = /\{\{\s*([^{}\s]+)\s*\}\}/g

/** A display template whose placeholders are all valid columns (tables) / paths (references), or ''. */
function displayTemplate(raw: unknown, source: LookupSource): string {
  if (typeof raw !== 'string') return ''
  const text = raw.replace(/[<>]/g, '').trim().slice(0, LOOKUP_LIMITS.maxLabelTemplate)
  if (!text.includes('{{')) return ''
  const refs = displayTemplateFields(text)
  if (!refs.length || refs.length > LOOKUP_LIMITS.maxColumns) return ''
  const valid = source === 'reference' ? isLookupPath : isLookupColumn
  return refs.every((r) => valid(r)) ? text : ''
}

/** Columns / paths a display template reads (`{{name}} ({{code}})` → name, code). */
export function displayTemplateFields(text: string | undefined): string[] {
  const out: string[] = []
  for (const m of String(text ?? '').matchAll(DISPLAY_TEMPLATE_RE)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

/** A display template filled from a record (missing values → ''; empty brackets and stray spaces tidied). */
export function renderDisplayTemplate(text: string, record: unknown): string {
  const filled = text.replace(DISPLAY_TEMPLATE_RE, (_m, path: string) => displayText(pathValue(record, path)))
  return filled.replace(/\(\s*\)|\[\s*\]/g, '').replace(/\s+/g, ' ').replace(/\s+([,.;:)\]])/g, '$1').trim()
}

/** Clean a stored / submitted lookup config (unknown props dropped, columns validated, bounds clamped). */
export function normalizeLookupConfig(raw: unknown): LookupConfig {
  const src = isPlainObject(raw) ? raw : {}
  const source: LookupSource = src.source === 'reference' ? 'reference' : src.source === 'extension' ? 'extension' : 'table'
  const out: LookupConfig = { source }
  if (source === 'table' || source === 'extension') {
    if (source === 'table' && typeof src.table_id === 'string' && src.table_id.trim()) out.table_id = src.table_id.trim().slice(0, 64)
    if (source === 'extension') {
      if (typeof src.extension === 'string' && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(src.extension)) out.extension = src.extension
      if (typeof src.provider === 'string' && /^[a-z][a-z0-9_]{0,40}$/.test(src.provider)) out.provider = src.provider
      if (typeof src.source_id === 'string' && src.source_id.trim()) out.source_id = src.source_id.trim().slice(0, 200)
      if (typeof src.source_label === 'string' && src.source_label.trim()) out.source_label = src.source_label.replace(/[<>]/g, '').trim().slice(0, 200)
    }
    const search = columnList(src.search_columns, isLookupColumn)
    const display = columnList(src.display_columns, isLookupColumn)
    if (search.length) out.search_columns = search
    if (display.length) out.display_columns = display
    if (src.match === 'prefix') out.match = 'prefix'
    if (isLookupColumn(src.value_column) && (source === 'extension' || src.value_column !== LOOKUP_ROW_ID)) out.value_column = src.value_column
    if (Array.isArray(src.filters)) {
      const filters: LookupFilter[] = []
      for (const f of src.filters) {
        if (!isPlainObject(f) || !isLookupColumn(f.column)) continue
        const operator = LOOKUP_FILTER_OPERATORS.includes(f.operator as LookupFilterOperator) ? f.operator as LookupFilterOperator : 'eq'
        const filter: LookupFilter = { column: f.column, operator }
        if (operator !== 'is_set' && operator !== 'is_not_set') filter.value = template(f.value)
        if (filters.length < LOOKUP_LIMITS.maxFilters) filters.push(filter)
      }
      if (filters.length) out.filters = filters
    }
    if (isPlainObject(src.sort) && isLookupColumn(src.sort.column)) {
      out.sort = { column: src.sort.column, direction: src.sort.direction === 'desc' ? 'desc' : 'asc' }
    }
  } else {
    if (typeof src.integration_id === 'string' && src.integration_id.trim()) out.integration_id = src.integration_id.trim().slice(0, 64)
    if (typeof src.reference_id === 'string' && src.reference_id.trim()) out.reference_id = src.reference_id.trim().slice(0, 64)
    if (isPlainObject(src.input_mappings)) {
      const mappings: Record<string, string> = {}
      for (const [name, value] of Object.entries(src.input_mappings).slice(0, 30)) {
        if (!/^[A-Za-z0-9_.$-]{1,100}$/.test(name) || name === '__proto__') continue
        const t = template(value)
        if (t) mappings[name] = t
      }
      if (Object.keys(mappings).length) out.input_mappings = mappings
    }
    const path = typeof src.results_path === 'string' ? normalizeCollectionPath(src.results_path) : ''
    if (path && isCollectionPath(path)) out.results_path = path
    const display = columnList(src.display_fields, isLookupPath)
    if (display.length) out.display_fields = display
    if (isLookupPath(src.value_field)) out.value_field = src.value_field
    const debounce = intIn(src.debounce_ms, 0, LOOKUP_LIMITS.maxDebounceMs)
    if (debounce !== undefined && debounce !== LOOKUP_LIMITS.defaultDebounceMs) out.debounce_ms = debounce
    const ttl = intIn(src.cache_ttl_s, 0, LOOKUP_LIMITS.maxCacheTtlS)
    if (ttl) out.cache_ttl_s = ttl
  }
  const labelTemplate = displayTemplate(src.label_template, source)
  if (labelTemplate) out.label_template = labelTemplate
  const descriptionTemplate = displayTemplate(src.description_template, source)
  if (descriptionTemplate) out.description_template = descriptionTemplate
  if (src.search_value === true) out.search_value = true
  const max = intIn(src.max_results, 1, LOOKUP_LIMITS.maxResults)
  if (max !== undefined && max !== LOOKUP_LIMITS.defaultMaxResults) out.max_results = max
  const minChars = intIn(src.min_chars, 0, LOOKUP_LIMITS.maxMinChars)
  if (minChars !== undefined && minChars !== LOOKUP_LIMITS.defaultMinChars) out.min_chars = minChars
  if (src.multiple === true) out.multiple = true
  if (src.allow_free_text === true) out.allow_free_text = true
  if (src.anonymous_read === true) out.anonymous_read = true
  if (src.display === 'cards') {
    out.display = 'cards'
    const valid = source === 'reference' ? isLookupPath : isLookupColumn
    const c = isPlainObject(src.cards) ? src.cards : {}
    const cards: LookupCards = {}
    if (valid(c.image)) { cards.image = c.image; if (c.image_style === 'avatar') cards.image_style = 'avatar' }
    if (valid(c.badge)) cards.badge = c.badge
    const fields = columnList(c.fields, valid).slice(0, 6)
    if (fields.length) cards.fields = fields
    const cols = intIn(c.columns, 1, 4)
    if (cols !== undefined && cols !== 2) cards.columns = cols
    if (c.select === false) cards.select = false
    if (Object.keys(cards).length) out.cards = cards
  }
  if (Array.isArray(src.fill)) {
    const fill: LookupFill[] = []
    for (const f of src.fill) {
      if (!isPlainObject(f)) continue
      const from = typeof f.from === 'string' ? f.from.trim() : ''
      const to = typeof f.to === 'string' ? f.to.trim() : ''
      const fromOk = source === 'reference' ? isLookupPath(from) : isLookupColumn(from)
      if (fromOk && FIELD_KEY_RE.test(to) && !fill.some((x) => x.to === to) && fill.length < LOOKUP_LIMITS.maxFill) fill.push({ from, to })
    }
    if (fill.length) out.fill = fill
  }
  return out
}

export function lookupMaxResults(config: LookupConfig): number {
  return config.max_results ?? LOOKUP_LIMITS.defaultMaxResults
}

export function lookupMinChars(config: LookupConfig): number {
  if (config.display === 'cards') return 0
  return config.min_chars ?? LOOKUP_LIMITS.defaultMinChars
}

export function lookupDebounceMs(config: LookupConfig): number {
  return config.source === 'reference' ? (config.debounce_ms ?? LOOKUP_LIMITS.defaultDebounceMs) : 200
}

/** Display fields (columns or paths) of the config, in order. */
export function lookupDisplayFields(config: LookupConfig): string[] {
  return (config.source === 'reference' ? config.display_fields : config.display_columns) ?? []
}

/** The field stored as the value (`row_id` = the data table row's id). */
export function lookupValueField(config: LookupConfig): string {
  if (config.source === 'extension') return config.value_column ?? 'id'
  return config.source === 'table' ? (config.value_column ?? LOOKUP_ROW_ID) : (config.value_field ?? '')
}

/** Every item field the server may return: display + value + fill sources (nothing else leaves the server). */
export function lookupItemFields(config: LookupConfig): string[] {
  const out: string[] = []
  for (const f of [...lookupDisplayFields(config), lookupValueField(config), ...displayTemplateFields(config.label_template), ...displayTemplateFields(config.description_template), ...(config.fill ?? []).map((x) => x.from), ...lookupCardFields(config)]) {
    if (f && !out.includes(f)) out.push(f)
  }
  return out
}

/** Item fields a card display reads (picture, badge, lines). */
export function lookupCardFields(config: LookupConfig): string[] {
  if (config.display !== 'cards' || !config.cards) return []
  return [config.cards.image, config.cards.badge, ...(config.cards.fields ?? [])].filter((f): f is string => !!f)
}

/** Columns the config touches (for validating against the table's columns). */
export function lookupTableColumns(config: LookupConfig): string[] {
  const out = new Set<string>([...(config.search_columns ?? []), ...(config.display_columns ?? []), ...displayTemplateFields(config.label_template), ...displayTemplateFields(config.description_template), ...(config.filters ?? []).map((f) => f.column), ...(config.fill ?? []).map((f) => f.from), ...lookupCardFields(config)])
  if (config.value_column) out.add(config.value_column)
  if (config.sort) out.add(config.sort.column)
  out.delete(LOOKUP_ROW_ID)
  return [...out]
}

/**
 * Problems with a lookup config the designer flags (and saves refuse):
 * missing source, columns or fields. `otherKeys` = the form's other value
 * field keys (fill targets must be one of them).
 */
export function lookupConfigProblem(config: LookupConfig | undefined, ownKey: string, otherKeys: string[]): string | null {
  if (!config) return 'Choose where the suggestions come from'
  if (config.source === 'table' || config.source === 'extension') {
    if (config.source === 'table' && !config.table_id) return 'Choose a data table'
    if (config.source === 'extension' && (!config.extension || !config.provider || !config.source_id)) return 'Choose the list the suggestions come from'
    if (!config.search_columns?.length) return 'Choose at least one column to search'
    if (!config.display_columns?.length && !config.label_template) return 'Choose at least one column to show'
  } else {
    if (!config.reference_id) return 'Choose an API reference'
    if (!config.display_fields?.length && !config.label_template) return 'Choose at least one field to show'
    if (!config.value_field) return 'Choose the field to store as the value'
  }
  for (const fill of config.fill ?? []) {
    if (fill.to === ownKey) return 'A lookup cannot fill itself'
    if (!otherKeys.includes(fill.to)) return `"Fill other fields" targets an unknown field "${fill.to}"`
  }
  return null
}

/* ── Items ───────────────────────────────────────────────────────────── */

/** Value at a dotted path of an object. */
export function pathValue(value: unknown, path: string): unknown {
  let cursor: unknown = value
  for (const segment of path.split('.')) {
    if (!segment) continue
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  // Never walk into a prototype: `__proto__.x` would write to Object.prototype
  // for the whole process (every tenant), not to this item.
  if (hasForbiddenSegment(path)) return
  const parts = path.split('.')
  let cursor = target
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cursor[parts[i]]
    if (!isPlainObject(next)) cursor[parts[i]] = {}
    cursor = cursor[parts[i]] as Record<string, unknown>
  }
  cursor[parts[parts.length - 1]] = value
}

function scalar(value: unknown): unknown {
  if (value === undefined) return null
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return typeof value === 'string' ? value.slice(0, 2000) : value
  }
  // Objects / arrays at a configured path: kept, size-bounded.
  try {
    const json = JSON.stringify(value)
    return json.length <= 4000 ? JSON.parse(json) : null
  } catch {
    return null
  }
}

export function displayText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    try { return JSON.stringify(value).slice(0, 200) } catch { return '' }
  }
  return String(value).slice(0, 500)
}

/**
 * A suggestion from a source record (a data table row's `{ row_id, ...data }`, or
 * one API item): only the configured fields are kept. Null when the record
 * has no usable value.
 */
export function toLookupItem(config: LookupConfig, record: unknown): LookupItem | null {
  if (!isPlainObject(record)) {
    // An API returning a list of strings / numbers: the item is its own value and label.
    if (config.source === 'reference' && (typeof record === 'string' || typeof record === 'number')) {
      const s = String(record)
      return { value: s, label: s, fields: { value: record } }
    }
    return null
  }
  const valueField = lookupValueField(config)
  const rawValue = valueField ? pathValue(record, valueField) : undefined
  if (rawValue === null || rawValue === undefined || rawValue === '' || typeof rawValue === 'object') return null
  const fields: Record<string, unknown> = {}
  for (const path of lookupItemFields(config)) setPath(fields, path, scalar(pathValue(record, path)))
  const value = String(rawValue)
  const item: LookupItem = { value, label: lookupLabel(config, record, value), fields }
  const description = lookupDescription(config, record)
  if (description) item.description = description
  return item
}

/** The label of a record / stored item: the label template, else the first shown field, else the value. */
export function lookupLabel(config: LookupConfig, record: unknown, value: string): string {
  if (config.label_template) {
    const text = renderDisplayTemplate(config.label_template, record)
    if (text) return text.slice(0, 500)
  }
  const texts = lookupDisplayFields(config).map((path) => displayText(pathValue(record, path))).filter(Boolean)
  return texts[0] ?? value
}

/** The secondary text of a suggestion: the description template, else the other shown fields joined. */
export function lookupDescription(config: LookupConfig, record: unknown): string {
  if (config.description_template) return renderDisplayTemplate(config.description_template, record).slice(0, 500)
  const texts = lookupDisplayFields(config).map((path) => displayText(pathValue(record, path))).filter(Boolean)
  return texts.slice(1).join(' · ')
}

/** `<key>_label` of a lookup field: the display label(s) of the stored value (an array when multiple). */
export function lookupLabelKey(key: string): string {
  return `${key}_label`
}

/** The results array of a reference response (`results_path`, or the response / its first array). */
export function lookupResultsArray(config: LookupConfig, data: unknown): unknown[] {
  // Any depth (`data.result.items`, `value[0].children`, `orders[].lines`); a single object at the path is one result.
  return collectionAt(data, config.results_path)
}

/**
 * Values to fill into other fields from a selected item. Single lookups
 * only (a multi-select fills from the most recently added item).
 */
export function lookupFillValues(config: LookupConfig, item: LookupItem | null): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const fill of config.fill ?? []) {
    const v = item ? pathValue(item.fields, fill.from) : null
    out[fill.to] = v === undefined || v === null ? null : typeof v === 'object' ? displayText(v) : v
  }
  return out
}

/** Selected value(s) as a list (a single value, an array, JSON array text or a comma list for multi). */
export function lookupValues(value: unknown, multiple: boolean | undefined): string[] {
  if (value === null || value === undefined || value === '') return []
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s) return []
    if (multiple && s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s)
        if (Array.isArray(parsed)) return parsed.map((v) => String(v ?? '').trim()).filter(Boolean)
      } catch { /* not JSON */ }
    }
    return [s]
  }
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)]
  return []
}

/* ── Templates (filters, reference inputs) ───────────────────────────── */

/**
 * `param.x` → `__form_params.x`, `var.x` → `__form_vars.x`: the form's parameters / variables in
 * the values (lib/forms/form-params.ts formContextPath; inlined so this module keeps no import of it).
 */
function contextPath(path: string): string | null {
  if (path === 'param' || path.startsWith('param.')) return `__form_params${path.slice(5)}`
  if (path === 'var' || path.startsWith('var.')) return `__form_vars${path.slice(3)}`
  if (path === 'control' || path.startsWith('control.')) return `__form_controls${path.slice(7)}`
  return null
}

const TEMPLATE_RE = /\{\{\s*([\w.\-[\]]+)\s*\}\}/g

/** Paths resolved at lookup time (the form's own values, the search text, the task); everything else is a workflow variable resolved when the task is created. */
export function isLookupTimePath(path: string): boolean {
  return /^(search|query|task_data|task|form|param|var|control|row)(\.|$)/.test(path)
}

/** Where a List lookup column's row travels in the lookup's values ({{row.<column>}} — the row being edited). */
export const LOOKUP_ROW_KEY = '__row'

/** The templates a lookup reads its inputs from (filter values, reference inputs). */
function lookupTemplates(config: LookupConfig | undefined): string[] {
  if (!config) return []
  return [...(config.filters ?? []).map((f) => f.value ?? ''), ...Object.values(config.input_mappings ?? {})]
}

/**
 * The form fields a lookup depends on (its parents: {{task_data.x}} /
 * {{form.x}} in a filter or an input) — a cascade: when one changes, the
 * selection is checked again and cleared when the source no longer offers it.
 */
export function lookupDependencyKeys(config: LookupConfig | undefined): string[] {
  const out: string[] = []
  for (const t of lookupTemplates(config)) for (const k of templateFieldKeys(t)) if (!out.includes(k)) out.push(k)
  return out
}

/** The columns of the same List row a List lookup column depends on ({{row.<column>}}). */
export function lookupRowDependencies(config: LookupConfig | undefined): string[] {
  const out: string[] = []
  for (const t of lookupTemplates(config)) for (const m of String(t).matchAll(TEMPLATE_RE)) {
    const hit = /^row\.([A-Za-z0-9_]+)/.exec(m[1])
    if (hit && !out.includes(hit[1])) out.push(hit[1])
  }
  return out
}

/** Field keys a template refers to as {{task_data.<key>}} / {{form.<key>}} / {{task.data.<key>}}. */
export function templateFieldKeys(text: string): string[] {
  const out: string[] = []
  for (const m of String(text ?? '').matchAll(TEMPLATE_RE)) {
    const hit = /^(?:task_data|form|task\.data)\.([a-z0-9_]+)/.exec(m[1])
    if (hit && !out.includes(hit[1])) out.push(hit[1])
  }
  return out
}

/**
 * Replace the workflow-variable parts of a lookup template ({{order_region}},
 * {{=FUNC()}} are left to the caller's resolver via `resolve`) while keeping
 * lookup-time references ({{search}}, {{task_data.x}}…) for the lookup.
 * Used by the engine when it creates the task.
 */
export function preResolveLookupTemplate(text: string, resolve: (path: string) => unknown): string {
  if (!text || !text.includes('{{')) return text
  return text.replace(TEMPLATE_RE, (whole, path: string) => {
    if (isLookupTimePath(path)) return whole
    const value = resolve(path)
    if (value === undefined || value === null) return ''
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  })
}

/** Workflow-variable templates of a config resolved (see preResolveLookupTemplate). */
export function preResolveLookupConfig(config: LookupConfig, resolve: (path: string) => unknown): LookupConfig {
  const out: LookupConfig = { ...config }
  if (config.filters) out.filters = config.filters.map((f) => (f.value === undefined ? f : { ...f, value: preResolveLookupTemplate(f.value, resolve) }))
  if (config.input_mappings) {
    out.input_mappings = Object.fromEntries(Object.entries(config.input_mappings).map(([k, v]) => [k, preResolveLookupTemplate(v, resolve)]))
  }
  return out
}

/**
 * Resolve a lookup-time template against the search text and the form's
 * values: {{search}} / {{query}}, {{task_data.<key>}} / {{form.<key>}} /
 * {{task.data.<key>}}, {{task.<column>}} (title, id, priority…). A template
 * that is exactly one reference returns the raw value; unknown paths → ''.
 */
export function resolveLookupTemplate(text: string, scope: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }): unknown {
  if (typeof text !== 'string' || !text.includes('{{')) return text
  const lookup = (path: string): unknown => {
    if (path === 'search' || path === 'query') return scope.search
    let m = /^(?:task_data|form|task\.data)\.(.+)$/.exec(path)
    if (m) return pathValue(scope.values, m[1])
    // {{param.x}} / {{var.x}}: the form's parameters and variables, validated by the server (lib/forms/form-params.ts).
    const context = contextPath(path)
    if (context) return pathValue(scope.values, context)
    // {{row.<column>}}: the List row a lookup column is edited in (a cascade inside the row).
    m = /^row\.(.+)$/.exec(path)
    if (m) return pathValue(scope.values[LOOKUP_ROW_KEY], m[1])
    m = /^task\.(.+)$/.exec(path)
    if (m && scope.task) return pathValue(scope.task, m[1])
    return undefined
  }
  const whole = /^\{\{\s*([\w.\-[\]]+)\s*\}\}$/.exec(text.trim())
  if (whole) {
    const v = lookup(whole[1])
    return v === undefined ? '' : v
  }
  return text.replace(TEMPLATE_RE, (_m, path: string) => {
    const v = lookup(path)
    return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  })
}

/** Display label of a stored item (`<key>_item` entry): its first display field, else the value. */
export function storedItemLabel(config: LookupConfig | undefined, item: unknown, value: string): string {
  if (!config || !isPlainObject(item)) return value
  return lookupLabel(config, item, value)
}

/**
 * The `<key>_label` to store for the selected value(s) and their stored
 * items: a string (single), a list (multiple) or null when nothing is chosen.
 * A value without an item (free text) labels itself.
 */
export function lookupStoredLabels(config: LookupConfig, value: unknown, stored: unknown): string | string[] | null {
  const values = lookupValues(value, config.multiple)
  const byValue = storedItemsByValue(config, stored)
  const labels = values.map((v) => storedItemLabel(config, byValue.get(v), v))
  if (config.multiple) return labels
  return labels[0] ?? null
}

/** Stored `<key>_item` entries (object or array) by value. */
export function storedItemsByValue(config: LookupConfig | undefined, stored: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>()
  if (!config) return out
  const valueField = lookupValueField(config)
  for (const entry of Array.isArray(stored) ? stored : stored ? [stored] : []) {
    if (!isPlainObject(entry)) continue
    const v = pathValue(entry, valueField)
    if (v !== undefined && v !== null && typeof v !== 'object') out.set(String(v), entry)
  }
  return out
}

/**
 * After a parent changed: the selected values the source still offers
 * (`offered` = what a re-check by value returned); null = all still valid.
 */
export function recheckedSelection(selected: string[], offered: string[]): string[] | null {
  const kept = selected.filter((v) => offered.includes(v))
  return kept.length === selected.length ? null : kept
}

/**
 * The designer preview's empty state when the lookup's filters hid every
 * match (lib/services/form-lookup.ts previewLookup `hidden_by_filters`):
 * "No matches: 1 row is hidden by this lookup's filter (Active = true)".
 */
export function hiddenByFiltersText(hidden: { count: number; more?: boolean; filters: string }): string {
  const one = hidden.count === 1 && !hidden.more
  return `No matches: ${hidden.count}${hidden.more ? '+' : ''} ${one ? 'row is' : 'rows are'} hidden by this lookup's filter (${hidden.filters})`
}
