import { z } from 'zod'
import { WIDGET_CONFIG_SCHEMAS, type WidgetConfig } from '@/lib/apps/schema'
import { catalogEntry } from '@/lib/apps/widgets'
import { isPlainObject } from '@/lib/utils/guards'
import {
  AGENT_WIDGET_BOUNDS, REPORT_WIDGET_KEY_RE, clampItem, isAgentGridId,
  type AgentGridId, type HomeGridId, type HomeLayout, type HomeLayoutItem,
} from './layout'

/**
 * Agent insight widgets on Home: the app page widgets of the same name
 * (agent_kpis, agent_trend, agent_breakdown, agent_leaderboard,
 * agent_recent_runs — lib/apps/schema.ts, lib/services/app-agent-insights.ts)
 * placed on a person's Home grid as `agent:<key>`.
 *
 * Each one is the person's own: { key, type, title, config, w, h } in
 * users.preferences.home_agent_widgets[tenantId].widgets. The config is the
 * app widget's config without page bindings (Home has no page filters):
 * scope (me | reports | my_teams | team | workspace | auto — the default),
 * team (a team id or my_teams), agent_id, include, date_range (a preset or
 * from / to) and the per-type settings. The data is read on the server with
 * the viewer's own scope rules (agentInsightWidget → agentInsights →
 * resolveInsightScope), exactly like an app page: a scope the person may not
 * use (or lost) is an empty widget with the reason, never data.
 *
 * The starter tile (`agent:starter`, an Agent KPIs tile on scope auto):
 * offered on the DEFAULT layout only (people who never customised Home),
 * and only to people who ran agents in the last 30 days or who may read the
 * whole workspace's agent insights while it had runs. A customised layout
 * never gains it; anyone can add it back from Add widget → Agents.
 *
 * Everything here is pure (unit-tested in __tests__/home-agent-widgets.test.ts).
 */

export const HOME_AGENT_WIDGET_TYPES = ['agent_kpis', 'agent_trend', 'agent_breakdown', 'agent_leaderboard', 'agent_recent_runs'] as const
export type HomeAgentWidgetType = (typeof HOME_AGENT_WIDGET_TYPES)[number]
export const MAX_HOME_AGENT_WIDGETS = 12
export const MAX_AGENT_WIDGET_TITLE = 120
/** users.preferences key: { [tenantId]: { widgets: HomeAgentWidget[], starter_dismissed?: true } }. */
export const AGENT_PREFERENCE_KEY = 'home_agent_widgets'

export interface HomeAgentWidgetDef {
  type: HomeAgentWidgetType
  /** Title in the Add widget menu and the card's default title. */
  title: string
  description: string
  /** Default size on the 12-column Home grid. */
  w: number
  h: number
}

const HOME_SIZES: Record<HomeAgentWidgetType, { w: number; h: number; title: string }> = {
  // KPI tiles in one row across the page: 4 rows = the top cards' height.
  agent_kpis: { w: 12, h: 4, title: 'Agent KPIs' },
  agent_trend: { w: 6, h: 8, title: 'Agent runs over time' },
  agent_breakdown: { w: 6, h: 8, title: 'Agent usage breakdown' },
  agent_leaderboard: { w: 6, h: 8, title: 'Agent usage leaderboard' },
  agent_recent_runs: { w: 6, h: 8, title: 'Recent agent runs' },
}

/** The Agents group of Home's Add widget menu (descriptions shared with the app widget catalogue). */
export const HOME_AGENT_WIDGETS: readonly HomeAgentWidgetDef[] = HOME_AGENT_WIDGET_TYPES.map((type) => ({
  type, title: HOME_SIZES[type].title, description: catalogEntry(type)?.description ?? '', w: HOME_SIZES[type].w, h: HOME_SIZES[type].h,
}))

export function isHomeAgentWidgetType(t: unknown): t is HomeAgentWidgetType {
  return typeof t === 'string' && (HOME_AGENT_WIDGET_TYPES as readonly string[]).includes(t)
}

export function agentWidgetDef(type: HomeAgentWidgetType): HomeAgentWidgetDef {
  return HOME_AGENT_WIDGETS.find((d) => d.type === type)!
}

/* ── The starter tile ──────────────────────────────────────────────────── */

export const AGENT_STARTER_KEY = 'starter'
export const AGENT_STARTER_ID: AgentGridId = `agent:${AGENT_STARTER_KEY}`
/** Runs, success rate, tokens and cost over the last 30 days, at the widest scope the person may see. */
export const AGENT_STARTER_CONFIG = { scope: 'auto', metrics: ['runs', 'success_rate', 'tokens', 'cost'] } as const
/** How far back "uses agents" looks for the starter tile. */
export const AGENT_STARTER_LOOKBACK_DAYS = 30

/* ── Ids ───────────────────────────────────────────────────────────────── */

export function agentGridId(key: string): AgentGridId { return `agent:${key}` }

export function parseAgentGridId(id: unknown): { key: string } | null {
  return isAgentGridId(id) ? { key: id.slice('agent:'.length) } : null
}

/** A widget id from REST / MCP: agent:<key> or a bare key. */
export function toAgentGridId(id: string): string {
  return REPORT_WIDGET_KEY_RE.test(id) ? agentGridId(id) : id
}

/** A new widget key (10 lowercase letters / digits), never the starter's. */
export function newAgentWidgetKey(taken: ReadonlySet<string> = new Set(), random: () => number = Math.random): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    let out = ''
    for (let i = 0; i < 10; i++) out += alphabet[Math.floor(random() * alphabet.length) % alphabet.length]
    if (out !== AGENT_STARTER_KEY && !taken.has(out)) return out
  }
}

/* ── Config ────────────────────────────────────────────────────────────── */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isFilterRef = (v: unknown) => isPlainObject(v) && 'filter' in v

/**
 * A Home agent widget's config: the app widget's schema (defaults applied),
 * minus what only an app page has — page filter / parameter bindings and
 * click-through. team: a team id or my_teams; agent_id: an agent id;
 * date_range: a preset ({ preset: '30d' }) or { from, to }. Scope defaults to
 * auto (the widest the person may see) — the server still decides.
 */
export function parseHomeAgentConfig(type: HomeAgentWidgetType, raw: unknown): { ok: true; config: WidgetConfig } | { ok: false; message: string } {
  const input: Record<string, unknown> = isPlainObject(raw) ? { ...raw } : {}
  delete input.click
  for (const key of ['team', 'agent_id', 'date_range'] as const) {
    if (isFilterRef(input[key])) return { ok: false, message: `${key}: Home widgets can't bind to a page filter; use a fixed value` }
  }
  if (input.scope === undefined) input.scope = 'auto'
  if (input.team !== undefined && input.team !== null && input.team !== 'my_teams' && !(typeof input.team === 'string' && UUID_RE.test(input.team))) {
    return { ok: false, message: 'team: a team id or my_teams' }
  }
  if (input.scope === 'team' && !input.team) return { ok: false, message: 'team: choose a team for scope team' }
  const parsed = (WIDGET_CONFIG_SCHEMAS[type] as z.ZodType).safeParse(input)
  if (!parsed.success) return { ok: false, message: parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ') }
  const config = parsed.data as Record<string, unknown>
  delete config.click
  return { ok: true, config: config as WidgetConfig }
}

/** A stored config → a valid one (the type's defaults when it no longer parses). */
export function normaliseHomeAgentConfig(type: HomeAgentWidgetType, raw: unknown): WidgetConfig {
  const parsed = parseHomeAgentConfig(type, raw)
  return parsed.ok ? parsed.config : (parseHomeAgentConfig(type, {}) as { ok: true; config: WidgetConfig }).config
}

/* ── Inputs (REST / MCP / actions) ─────────────────────────────────────── */

const title = z.string().trim().max(MAX_AGENT_WIDGET_TITLE).nullable().optional().describe('Title shown on the card (empty: the widget type\'s title)')
const configInput = z.record(z.string(), z.unknown()).describe(
  'The app widget\'s settings without page bindings: scope (auto default | me | reports | my_teams | team | workspace), team (a team id or my_teams; with scope team), '
  + 'agent_id, include (all | agents | assistant), date_range ({ preset: "7d" | "30d" | "90d" | "this_month" | … } or { from, to }; default the last 30 days); '
  + 'agent_kpis: metrics [runs, users, success_rate, avg_duration, tokens, cost], compare; agent_trend: measure, interval, stack_by; '
  + 'agent_breakdown: by, measure, chart (horizontal_bar | bar | donut | pie | table), limit; agent_leaderboard: by (person | team), measure, limit; agent_recent_runs: limit',
)
const size = {
  w: z.number().int().min(AGENT_WIDGET_BOUNDS.minW).max(AGENT_WIDGET_BOUNDS.maxW).optional(),
  h: z.number().int().min(AGENT_WIDGET_BOUNDS.minH).max(AGENT_WIDGET_BOUNDS.maxH).optional(),
}

export const addAgentWidgetInputSchema = z.object({
  type: z.enum(HOME_AGENT_WIDGET_TYPES).describe('agent_kpis | agent_trend | agent_breakdown | agent_leaderboard | agent_recent_runs'),
  title,
  config: configInput.optional(),
  ...size,
}).strict()
export type AddAgentWidgetInput = z.infer<typeof addAgentWidgetInputSchema>

export const updateAgentWidgetInputSchema = z.object({
  title,
  config: configInput.optional().describe('Replaces the settings (validated as on add)'),
  ...size,
}).strict()
export type UpdateAgentWidgetInput = z.infer<typeof updateAgentWidgetInputSchema>

/* ── Stored widgets ────────────────────────────────────────────────────── */

export interface HomeAgentWidget {
  key: string
  type: HomeAgentWidgetType
  title: string | null
  config: WidgetConfig
  w: number
  h: number
  added_at: string
}

export interface HomeAgentWidgetStore {
  widgets: HomeAgentWidget[]
  /** The person removed the starter tile: never offer it on their default layout again. */
  starter_dismissed: boolean
}

const clampN = (n: unknown, lo: number, hi: number, fallback: number) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback)

/** Stored value (one workspace's) → valid widgets (bad entries and duplicate keys dropped, at most MAX_HOME_AGENT_WIDGETS + the starter). */
export function normaliseAgentWidgetStore(raw: unknown): HomeAgentWidgetStore {
  const value = isPlainObject(raw) ? raw : {}
  const list = Array.isArray(value.widgets) ? value.widgets : []
  const seen = new Set<string>()
  const widgets: HomeAgentWidget[] = []
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    const key = typeof entry.key === 'string' && REPORT_WIDGET_KEY_RE.test(entry.key) ? entry.key : null
    if (!key || seen.has(key) || !isHomeAgentWidgetType(entry.type)) continue
    if (key !== AGENT_STARTER_KEY && widgets.filter((w) => w.key !== AGENT_STARTER_KEY).length >= MAX_HOME_AGENT_WIDGETS) continue
    seen.add(key)
    const def = agentWidgetDef(entry.type)
    const titleText = typeof entry.title === 'string' ? entry.title.trim().slice(0, MAX_AGENT_WIDGET_TITLE) : ''
    widgets.push({
      key, type: entry.type, title: titleText || null,
      config: normaliseHomeAgentConfig(entry.type, entry.config),
      w: clampN(entry.w, AGENT_WIDGET_BOUNDS.minW, AGENT_WIDGET_BOUNDS.maxW, def.w),
      h: clampN(entry.h, AGENT_WIDGET_BOUNDS.minH, AGENT_WIDGET_BOUNDS.maxH, def.h),
      added_at: typeof entry.added_at === 'string' ? entry.added_at : new Date(0).toISOString(),
    })
  }
  return { widgets, starter_dismissed: value.starter_dismissed === true }
}

/** The starter tile as a widget (its stored settings when the person edited it, else the preset). */
export function starterWidget(store: HomeAgentWidgetStore): HomeAgentWidget {
  const stored = store.widgets.find((w) => w.key === AGENT_STARTER_KEY)
  if (stored) return stored
  const def = agentWidgetDef('agent_kpis')
  return { key: AGENT_STARTER_KEY, type: 'agent_kpis', title: null, config: normaliseHomeAgentConfig('agent_kpis', AGENT_STARTER_CONFIG), w: def.w, h: def.h, added_at: new Date(0).toISOString() }
}

/* ── Metadata and placing them in a layout ─────────────────────────────── */

export interface AgentWidgetMeta {
  /** Grid id: agent:<key>. */
  id: AgentGridId
  key: string
  type: HomeAgentWidgetType
  /** The title override, else the type's title. */
  title: string
  /** The override itself (null: the type's title). */
  title_override: string | null
  config: WidgetConfig
  /** Size it is added at. */
  w: number
  h: number
  /** The starter tile (agent:starter). */
  starter: boolean
  /** The starter tile is part of this person's default layout. */
  default_on: boolean
}

export function agentWidgetMeta(w: HomeAgentWidget, opts: { starter?: boolean; defaultOn?: boolean } = {}): AgentWidgetMeta {
  return {
    id: agentGridId(w.key), key: w.key, type: w.type, title: w.title || agentWidgetDef(w.type).title, title_override: w.title,
    config: w.config, w: w.w, h: w.h, starter: !!opts.starter, default_on: !!opts.defaultOn,
  }
}

/**
 * Every agent widget this person has: their own ones, then the starter tile
 * (always known, so a layout that holds it keeps it; default_on when it
 * belongs on their default layout).
 */
export function agentWidgetMetas(store: HomeAgentWidgetStore, starterDefault: boolean): AgentWidgetMeta[] {
  const own = store.widgets.filter((w) => w.key !== AGENT_STARTER_KEY).map((w) => agentWidgetMeta(w))
  return [...own, agentWidgetMeta(starterWidget(store), { starter: true, defaultOn: starterDefault && !store.starter_dismissed })]
}

/**
 * A normalised layout with this person's agent widgets applied:
 *  - agent ids the person no longer has (removed) leave the items and the
 *    hidden list;
 *  - their own widgets the layout doesn't mention (just added) go last, at
 *    their own size;
 *  - on the DEFAULT layout only (`isDefault`: nothing saved for this
 *    workspace), a default-on starter tile the layout doesn't mention goes
 *    last. A customised layout never gains it.
 * Pure: the server passes the metas (agentWidgetMetas); the dashboard does
 * the same for its default layout.
 */
export function applyAgentWidgets(layout: HomeLayout, metas: readonly Pick<AgentWidgetMeta, 'id' | 'w' | 'h' | 'starter' | 'default_on'>[], opts: { isDefault: boolean }): HomeLayout {
  const known = new Map<string, Pick<AgentWidgetMeta, 'id' | 'w' | 'h' | 'starter' | 'default_on'>>(metas.map((m) => [m.id, m]))
  const keep = (id: HomeGridId) => !isAgentGridId(id) || known.has(id)
  const items: HomeLayoutItem[] = layout.items.filter((i) => keep(i.id))
  const hidden = layout.hidden.filter(keep)
  const mentioned = new Set<string>([...items.map((i) => i.id), ...hidden])
  for (const m of metas) {
    if (mentioned.has(m.id)) continue
    if (m.starter ? !(opts.isDefault && m.default_on) : false) continue
    items.push(clampItem(m.id, m.w, m.h))
    mentioned.add(m.id)
  }
  return { items, hidden }
}

/** Agent widgets the layout holds neither as items nor hidden (offered in Add widget → Agents). */
export function addableAgentWidgets<T extends { id: string }>(layout: HomeLayout, metas: readonly T[]): T[] {
  const mentioned = new Set<string>([...layout.items.map((i) => i.id), ...layout.hidden])
  return metas.filter((m) => !mentioned.has(m.id))
}
