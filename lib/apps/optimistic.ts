import { z } from 'zod'

/* eslint-disable @typescript-eslint/no-explicit-any -- widget data of many shapes */

/**
 * Optimistic changes and background runs for app actions (pure, client-safe;
 * __tests__/apps-optimistic.test.ts).
 *
 * A button, row action, prompt or conversation reply that starts a workflow
 * (or writes a data table row) may say what the page should look like once
 * it worked — `optimistic` — and the page shows that at once, before the
 * server answers:
 *
 *   { insert: { widget, row: { field: template } } }        a new row, marked pending
 *   { update: { widget, key: "{{row._id}}", set: { … } } }   the row shows the new values
 *   { remove: { widget, key } }                              the row disappears
 *   { vars: { name: template } }                             page / app variables change
 *
 * The changes go into the client query cache of the target widgets (React
 * Query; components/apps/optimistic-cache.ts), are re-applied over any read
 * that lands while the action is still pending, and then:
 *   - confirmed: the widgets are read fresh (past the shared read cache);
 *   - failed (the run failed, result_ok false, the action was refused):
 *     rolled back, with the run's result_message / error in a toast.
 *
 * `run: "background"` on a start_workflow action: the server starts the run
 * and answers at once with a signed run ticket; the page learns the outcome
 * through the run status endpoint (lib/services/app-run-status.ts) and runs
 * the rest of the rule then (messages, on_result, refresh, run_finished).
 * An action with `optimistic` and no explicit wait runs in the background by
 * default; reactions that need the person (reveal a secret, open a page,
 * confirm and run again) always wait.
 *
 * Governance is unchanged: optimistic changes are presentation only (the
 * browser's own cache), and the server runs only the saved action.
 */

export const OPTIMISTIC_LIMITS = { ops: 4, fields: 30, vars: 10 } as const

const tpl = z.string().max(2000)
const widgetRef = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i, 'A widget id')
const fieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/, 'A field name: letters, numbers, _ . -')
const fieldMap = z.record(fieldName, tpl).refine((r) => Object.keys(r).length <= OPTIMISTIC_LIMITS.fields, `At most ${OPTIMISTIC_LIMITS.fields} fields`)

export const optimisticInsertSchema = z.object({
  widget: widgetRef,
  /** The new row's values (templates: {{prompt.x}}, {{var.x}}, {{sys.user.name}}). */
  row: fieldMap.default({}),
  /** Where the row appears (default: first). */
  position: z.enum(['start', 'end']).optional(),
}).strict()
export const optimisticUpdateSchema = z.object({
  widget: widgetRef,
  /** The row's key (a template: {{row._id}}, {{filter.ticket}}). Matched against the row's id, then its _id / id fields, or `key_field`. */
  key: tpl.min(1),
  key_field: fieldName.nullable().optional(),
  set: fieldMap,
}).strict()
export const optimisticRemoveSchema = z.object({
  widget: widgetRef,
  key: tpl.min(1),
  key_field: fieldName.nullable().optional(),
}).strict()

const oneOrMany = <T extends z.ZodTypeAny>(s: T) => z.union([s, z.array(s).min(1).max(OPTIMISTIC_LIMITS.ops)])

export const optimisticSchema = z.object({
  insert: oneOrMany(optimisticInsertSchema).optional(),
  update: oneOrMany(optimisticUpdateSchema).optional(),
  remove: oneOrMany(optimisticRemoveSchema).optional(),
  /** Page / app variables (declared) set at once, put back when the action fails. */
  vars: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/), tpl).refine((r) => Object.keys(r).length <= OPTIMISTIC_LIMITS.vars, `At most ${OPTIMISTIC_LIMITS.vars} variables`).optional(),
}).strict()
export type OptimisticConfig = z.output<typeof optimisticSchema>

/** How a start_workflow action runs: wait for the run (bounded), or start it in the background and answer at once. */
export const RUN_MODES = ['wait', 'background'] as const
export type RunMode = (typeof RUN_MODES)[number]

/** The run variables a background run always reads back (to tell a refusal from success). */
export const RESULT_FLAG_VARIABLES = ['result_ok', 'result_message'] as const

const list = <T>(v: T | T[] | undefined | null): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])

/** Is anything configured? */
export function hasOptimistic(c: OptimisticConfig | null | undefined): c is OptimisticConfig {
  return !!c && (list(c.insert).length + list(c.update).length + list(c.remove).length + Object.keys(c.vars ?? {}).length) > 0
}

/** The widgets an optimistic config changes (refreshed when the action ends). */
export function optimisticWidgets(c: OptimisticConfig | null | undefined): string[] {
  if (!c) return []
  return [...new Set([...list(c.insert), ...list(c.update), ...list(c.remove)].map((o) => o.widget))]
}

/** Every template of a config rewritten (row actions: {{row.x}} → {{event.row.x}}; replies: {{reply.text}} → {{prompt.reply_text}}). */
export function mapOptimisticTemplates(c: OptimisticConfig, fn: (t: string) => string): OptimisticConfig {
  const map = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, fn(v)]))
  const out: OptimisticConfig = {}
  if (c.insert) out.insert = Array.isArray(c.insert) ? c.insert.map((o) => ({ ...o, row: map(o.row) })) : { ...c.insert, row: map(c.insert.row) }
  if (c.update) out.update = Array.isArray(c.update) ? c.update.map((o) => ({ ...o, key: fn(o.key), set: map(o.set) })) : { ...c.update, key: fn(c.update.key), set: map(c.update.set) }
  if (c.remove) out.remove = Array.isArray(c.remove) ? c.remove.map((o) => ({ ...o, key: fn(o.key) })) : { ...c.remove, key: fn(c.remove.key) }
  if (c.vars) out.vars = map(c.vars)
  return out
}

export type OptimisticOp =
  | { kind: 'insert'; widget: string; id: string; row: Record<string, unknown>; position: 'start' | 'end' }
  | { kind: 'update'; widget: string; key: string; key_field: string | null; set: Record<string, unknown> }
  | { kind: 'remove'; widget: string; key: string; key_field: string | null }

export interface ResolvedOptimistic { ops: OptimisticOp[]; vars: Record<string, unknown> }

/** The config with its templates resolved (`resolve`: the page's template resolver); `seed` makes inserted ids unique per action. */
export function resolveOptimistic(c: OptimisticConfig | null | undefined, resolve: (t: string) => unknown, seed: string): ResolvedOptimistic {
  const out: ResolvedOptimistic = { ops: [], vars: {} }
  if (!c) return out
  const text = (t: string) => { const v = resolve(t); return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v) }
  const values = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, t]) => [k, resolve(t) ?? '']))
  list(c.insert).forEach((o, i) => out.ops.push({ kind: 'insert', widget: o.widget, id: `pending-${seed}-${i}`, row: values(o.row), position: o.position ?? 'start' }))
  for (const o of list(c.update)) { const key = text(o.key).trim(); if (key) out.ops.push({ kind: 'update', widget: o.widget, key, key_field: o.key_field ?? null, set: values(o.set) }) }
  for (const o of list(c.remove)) { const key = text(o.key).trim(); if (key) out.ops.push({ kind: 'remove', widget: o.widget, key, key_field: o.key_field ?? null }) }
  for (const [k, t] of Object.entries(c.vars ?? {})) out.vars[k] = resolve(t) ?? ''
  return out
}

/** The marker on a row / card / item shown before the server confirmed it ('insert' | 'update'). */
export const PENDING_KEY = '__pending'
export const isPending = (row: unknown): boolean => !!row && typeof row === 'object' && !!(row as Record<string, unknown>)[PENDING_KEY]

/** Does a row match a key: its id, else its _id / id field — or exactly `key_field` when given. */
export function rowMatches(id: unknown, record: Record<string, unknown> | null | undefined, key: string, keyField?: string | null): boolean {
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v))
  if (keyField) return s(record?.[keyField]) === key || (keyField === 'id' && s(id) === key)
  return s(id) === key || s(record?._id) === key || s(record?.id) === key
}

export interface ApplyOptions {
  /** card_view: a record → its card (the widget's template; lib/apps/card-map.ts toCard). */
  card?: (record: Record<string, unknown>, id: string) => Record<string, unknown>
  now?: () => string
}

const textOf = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))

/**
 * One change applied to a widget's data (a new object; the same object when
 * the widget's data has no rows of that kind). Grids and tables (rows),
 * card views (cards), filtered lists (items), conversations (items), record
 * cards (row) and record details (fields, update only).
 */
export function applyOptimisticOp(data: unknown, op: OptimisticOp, o: ApplyOptions = {}): unknown {
  if (!data || typeof data !== 'object') return data
  const d = data as Record<string, any>
  const now = o.now?.() ?? new Date().toISOString()
  const count = (delta: number) => (typeof d.total === 'number' ? { total: Math.max(0, d.total + delta) } : {})
  const withRows = <T extends Record<string, any>>(key: string, rows: T[], match: (r: T) => boolean, make: (r: T) => T, insert: () => T) => {
    if (op.kind === 'insert') return { ...d, [key]: op.position === 'end' ? [...rows, insert()] : [insert(), ...rows], ...count(1) }
    if (op.kind === 'remove') { const next = rows.filter((r) => !match(r)); return next.length === rows.length ? d : { ...d, [key]: next, ...count(next.length - rows.length) } }
    let hit = false
    const next = rows.map((r) => (match(r) ? ((hit = true), make(r)) : r))
    return hit ? { ...d, [key]: next } : d
  }
  const key = op.kind === 'insert' ? op.id : op.key
  const keyField = op.kind === 'insert' ? null : op.key_field
  const set = op.kind === 'update' ? op.set : {}
  switch (d.type) {
    case 'data_grid': case 'table_view': {
      if (!Array.isArray(d.rows)) return d
      return withRows('rows', d.rows, (r) => rowMatches(r.id, r.data, key, keyField),
        (r) => ({ ...r, data: { ...r.data, ...set }, [PENDING_KEY]: 'update' }),
        () => ({ id: key, data: op.kind === 'insert' ? { ...op.row } : {}, updated_at: now, created_at: now, [PENDING_KEY]: 'insert' }))
    }
    case 'card_view': {
      if (!Array.isArray(d.cards)) return d
      const record = (c: Record<string, any>) => ({ ...(c.row ?? {}), ...(c.values ?? {}) })
      return withRows('cards', d.cards, (c) => rowMatches(c.id, record(c), key, keyField),
        (c) => { const rec = { ...record(c), ...set }; return { ...c, ...(o.card ? o.card(rec, c.id) : { values: { ...(c.values ?? {}), ...stringify(set) }, row: { ...(c.row ?? {}), ...stringify(set) } }), id: c.id, [PENDING_KEY]: 'update' } },
        () => { const rec = op.kind === 'insert' ? op.row : {}; return { ...(o.card ? o.card(rec, key) : { title: textOf(rec.title ?? rec.name ?? Object.values(rec)[0]) || 'New', subtitle: null, description: null, image: null, badge: null, badge_tone: 'neutral', fields: [], footer: null, values: stringify(rec), row: stringify(rec) }), id: key, [PENDING_KEY]: 'insert' } })
    }
    case 'filtered_list': {
      if (!Array.isArray(d.items)) return d
      return withRows('items', d.items, (it) => rowMatches(it.id, it.row, key, keyField),
        (it) => ({ ...it, row: { ...(it.row ?? {}), ...set }, ...('title' in set ? { title: textOf(set.title) } : {}), ...('subtitle' in set ? { subtitle: textOf(set.subtitle) } : {}), [PENDING_KEY]: 'update' }),
        () => { const rec = op.kind === 'insert' ? op.row : {}; return { id: key, title: textOf(rec.title ?? rec.name ?? Object.values(rec)[0]) || 'New', subtitle: rec.subtitle === undefined ? null : textOf(rec.subtitle), value: null, row: rec, [PENDING_KEY]: 'insert' } })
    }
    case 'conversation': {
      if (!Array.isArray(d.items)) return d
      return withRows('items', d.items, (it) => rowMatches(it.id, it, key, keyField),
        (it) => ({ ...it, ...('body' in set ? { body: textOf(set.body) } : {}), [PENDING_KEY]: 'update' }),
        () => { const rec = op.kind === 'insert' ? op.row : {}; return { id: key, sender: rec.sender === undefined ? null : textOf(rec.sender), role: rec.role === undefined ? null : textOf(rec.role), side: rec.side === 'left' ? 'left' : 'right', at: rec.at ?? now, body: textOf(rec.body ?? rec.message ?? rec.text), attachments: [], title: rec.title === undefined ? null : textOf(rec.title), icon: null, details: null, [PENDING_KEY]: 'insert' } })
    }
    case 'record_card': {
      if (op.kind !== 'update' || !d.row || !rowMatches(d.row.id, d.row.data, key, keyField)) return d
      return { ...d, row: { ...d.row, data: { ...d.row.data, ...set } }, [PENDING_KEY]: 'update' }
    }
    case 'record_details': {
      // One record per widget: an update with any key changes its fields (and badge / title / published values of those keys).
      if (op.kind !== 'update' || !Array.isArray(d.sections)) return d
      const sections = d.sections.map((s: any) => ({ ...s, fields: (s.fields ?? []).map((f: any) => (f.key in set ? { ...f, value: set[f.key] } : f)) }))
      // Published values (page variables): one named like a changed key takes it; a published record (as: "record", JSON) gets the changed fields it has.
      const patchRecord = (v: string) => { try { const o = JSON.parse(v); if (!o || typeof o !== 'object' || Array.isArray(o)) return v; const hit = Object.keys(set).filter((k) => k in o); return hit.length ? JSON.stringify({ ...o, ...Object.fromEntries(hit.map((k) => [k, set[k]])) }) : v } catch { return v } }
      const published = d.published ? Object.fromEntries(Object.entries(d.published as Record<string, string>).map(([k, v]) => [k, k in set ? textOf(set[k]) : typeof v === 'string' && v.startsWith('{') ? patchRecord(v) : v])) : d.published
      return { ...d, sections, published, [PENDING_KEY]: 'update' }
    }
    default: return d
  }
}

function stringify(m: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, textOf(v)]))
}

/** Every change of an action for one widget, in order. */
export function applyOptimisticOps(data: unknown, ops: readonly OptimisticOp[], widget: string, o: ApplyOptions = {}): unknown {
  let out = data
  for (const op of ops) if (op.widget === widget) out = applyOptimisticOp(out, op, o)
  return out
}

/**
 * Did a run fail, from its result: the run failed (its error), or the
 * workflow said no (result_ok false → its result_message). Null: it worked.
 */
export function runFailure(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  if (r.status === 'failed') return typeof r.error === 'string' && r.error ? r.error : 'The workflow run failed'
  if (r.result_ok === false || r.result_ok === 'false') return typeof r.result_message === 'string' && r.result_message ? r.result_message : 'That didn’t work'
  return null
}

/** Fields of a start action's own result (never run variables). */
const RESULT_OWN_FIELDS = new Set(['status', 'run_id', 'job_id', 'error', 'started', 'background', 'ticket'])
const FALSE_WORDS = new Set(['false', '0', 'no', 'off'])

/**
 * A condition over a run's result variable (results.<n>.<variable>) made
 * explicit about "false": a variable the workflow never set is NOT false.
 * The shared evaluator (lib/forms/form-rules.ts) reads a blank value as
 * false (right for an unticked checkbox), so `result_ok eq "false"` held for
 * every run of a workflow that doesn't set result_ok — a reply "not sent",
 * a refusal toast, no success message, although the run worked.
 *   eq  false → all [ is_set, eq false ]
 *   neq false → any [ is_not_set, neq false ]
 * Other conditions, and the start action's own fields (status, error…), are unchanged.
 */
export function explicitResultCondition<C extends { column: string; operator: string; value?: string }>(c: C): C | { match: 'all' | 'any'; conditions: C[] } {
  const field = /^results\.\d+\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(String(c.column))?.[1]
  if (!field || RESULT_OWN_FIELDS.has(field) || !FALSE_WORDS.has(String(c.value ?? '').trim().toLowerCase())) return c
  if (c.operator === 'eq') return { match: 'all', conditions: [{ ...c, operator: 'is_set', value: undefined }, c] }
  if (c.operator === 'neq') return { match: 'any', conditions: [{ ...c, operator: 'is_not_set', value: undefined }, c] }
  return c
}

/** Run statuses that mean the engine is still working on it (anything else: it returned — finished, failed, or waiting for a person). */
export const RUN_ACTIVE_STATUSES: ReadonlySet<string> = new Set(['pending', 'queued', 'running', 'lease_lost', 'claimed', 'processing'])

/**
 * Does a button / row action's start_workflow run in the background?
 * Explicit wait (wait: true / run: "wait") waits; reactions that need the
 * person (reveal a secret, open a page, confirm and run again) wait;
 * otherwise run "background", or an optimistic config with no explicit wait.
 */
export function runsInBackground(a: { run?: RunMode | null; wait?: boolean | null; optimistic?: OptimisticConfig | null; on_result?: ReadonlyArray<{ reveal?: unknown; open_page?: unknown; confirm?: unknown; rerun_inputs?: unknown }> | null }): boolean {
  if (a.wait === true || a.run === 'wait') return false
  if ((a.on_result ?? []).some((r) => r.reveal || r.open_page || r.confirm || r.rerun_inputs)) return false
  return a.run === 'background' || hasOptimistic(a.optimistic)
}

/** Why a background run was asked for but waits instead (the builder's note), or null. */
export function backgroundBlocked(a: Parameters<typeof runsInBackground>[0]): string | null {
  if (a.run !== 'background') return null
  const r = (a.on_result ?? []).find((x) => x.reveal || x.open_page || x.confirm || x.rerun_inputs)
  if (!r) return a.wait === true ? 'wait is on: the button waits for the run' : null
  return r.reveal ? 'It reveals a secret from the run, so it waits for the run' : r.open_page ? 'It opens a page with the run’s result, so it waits for the run' : 'It asks to confirm and run again, so it waits for the run'
}

/**
 * For the builder (automatic default): the widgets on the page that read
 * from the same source as the workflow writes, judged from its inputs —
 * a widget whose reference / table the button's row comes from. Pure
 * heuristic over the page's widgets: grids / card views / lists / record
 * details reading `source` (a reference or table id).
 */
export function suggestTargets(widgets: ReadonlyArray<{ id: string; type: string; config?: unknown }>, from: { widget?: string | null } = {}): Array<{ id: string; type: string }> {
  const rowWidgets = new Set(['data_grid', 'card_view', 'filtered_list', 'table_view', 'record_details', 'record_card', 'conversation'])
  const sourceOf = (c: any) => c?.reference_id ?? c?.table_id ?? null
  const origin = from.widget ? widgets.find((w) => w.id === from.widget) : null
  const src = origin ? sourceOf(origin.config) : null
  return widgets.filter((w) => rowWidgets.has(w.type) && (src ? sourceOf(w.config) === src : true)).map((w) => ({ id: w.id, type: w.type }))
}
