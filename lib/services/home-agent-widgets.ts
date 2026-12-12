/**
 * Agent insight widgets on Home (lib/home/agent-widgets.ts has the model):
 * a person's own agent KPIs, runs over time, usage breakdown, leaderboard and
 * recent runs widgets, stored in users.preferences.home_agent_widgets keyed
 * by workspace, placed on their Home grid as agent:<key>.
 *
 * Data: getAgentWidgetData runs agentInsightWidget (the same code as an app
 * page's widget) as the caller, so the scope rules are the ones in
 * lib/services/agent-insights.ts (decideScope / resolveInsightScope): a
 * member sees their own runs, team leads their teams, managers their
 * reports, workspace readers (agents.view, observability.view,
 * assistants.manage) the workspace. A saved scope the person may not use —
 * or no longer may — answers { type: 'empty', reason }, never data. Nothing
 * is filtered in the browser.
 *
 * The starter tile (agent:starter) joins the DEFAULT layout of people who
 * ran agents in the last 30 days, or who may read the whole workspace while
 * it had agent runs (starterBelongsOnDefault).
 */

import {
  AGENT_PREFERENCE_KEY, AGENT_STARTER_KEY, AGENT_STARTER_LOOKBACK_DAYS, MAX_HOME_AGENT_WIDGETS,
  addAgentWidgetInputSchema, agentGridId, agentWidgetDef, agentWidgetMeta, agentWidgetMetas, newAgentWidgetKey, normaliseAgentWidgetStore,
  parseAgentGridId, parseHomeAgentConfig, starterWidget, updateAgentWidgetInputSchema,
  type AgentWidgetMeta, type HomeAgentWidget, type HomeAgentWidgetStore, type HomeAgentWidgetType,
} from '@/lib/home/agent-widgets'
import { INSIGHT_SCOPES, INSIGHT_SCOPE_LABELS, decideScope, insightAccessFrom, type InsightScope } from '@/lib/agents/insights'
import type { WidgetConfig } from '@/lib/apps/schema'
import { dbError, serviceRoleClient } from './_shared'
import { hasPerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { agentInsightWidget, type AgentInsightWidgetData } from './app-agent-insights'
import { scopeFacts } from './agent-insights'
import { deniedObjectIds } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped JSON columns */

function actor(ctx: ServiceContext): string {
  if (!ctx.actorId) throw ServiceError.forbidden('Home is personal: use a credential bound to a user')
  return ctx.actorId
}

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {}

/* ── Storage ─────────────────────────────────────────────────────────── */

/** This workspace's agent widgets from already-read preferences. */
export function agentStoreOf(prefs: Record<string, unknown>, tenantId: string): HomeAgentWidgetStore {
  return normaliseAgentWidgetStore(asObject(prefs[AGENT_PREFERENCE_KEY])[tenantId])
}

async function readStore(ctx: ServiceContext): Promise<{ db: AnySupabaseClient; prefs: Record<string, unknown>; store: HomeAgentWidgetStore }> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('users').select('preferences').eq('id', me).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('User not found')
  const prefs = asObject(data.preferences)
  return { db, prefs, store: agentStoreOf(prefs, ctx.tenantId) }
}

async function writeStore(ctx: ServiceContext, db: AnySupabaseClient, prefs: Record<string, unknown>, store: HomeAgentWidgetStore): Promise<void> {
  const all = asObject(prefs[AGENT_PREFERENCE_KEY])
  if (store.widgets.length || store.starter_dismissed) all[ctx.tenantId] = { widgets: store.widgets, ...(store.starter_dismissed ? { starter_dismissed: true } : {}) }
  else delete all[ctx.tenantId]
  const next = { ...prefs }
  if (Object.keys(all).length) next[AGENT_PREFERENCE_KEY] = all
  else delete next[AGENT_PREFERENCE_KEY]
  const { error } = await (db as any).from('users').update({ preferences: next }).eq('id', actor(ctx))
  if (error) throw dbError(error)
}

/* ── The starter tile ────────────────────────────────────────────────── */

/**
 * Does the starter Agent KPIs tile belong on this person's default Home?
 * Yes when they ran an agent in the last 30 days (they started it, or it
 * acted for them), or when they may read the whole workspace's agent
 * insights and the workspace had agent runs in that time. Two indexed
 * "limit 1" reads, only for people still on the default layout; any error
 * means no (Home never fails because of it).
 */
export async function starterBelongsOnDefault(ctx: ServiceContext, now: Date = new Date()): Promise<boolean> {
  const me = ctx.actorId
  if (!me) return false
  try {
    const db = (await serviceRoleClient(ctx)) as any
    const since = new Date(now.getTime() - AGENT_STARTER_LOOKBACK_DAYS * 86_400_000).toISOString()
    const runs = () => db.from('agent_runs').select('id').eq('tenant_id', ctx.tenantId).gte('started_at', since)
    const started = await runs().eq('initiated_by', me).limit(1)
    if (started.data?.length) return true
    const actedFor = await runs().is('initiated_by', null).eq('actor_id', me).limit(1)
    if (actedFor.data?.length) return true
    if (!insightAccessFrom((p) => hasPerm(ctx, p)).workspace) return false
    const any = await runs().limit(1)
    return !!any.data?.length
  } catch {
    return false
  }
}

/**
 * This person's agent widgets for the Home layout read. `customised`: they
 * saved a layout for this workspace (then the starter is never added, so
 * its check is skipped).
 */
export async function agentWidgetExtras(ctx: ServiceContext, prefs: Record<string, unknown>, opts: { customised: boolean }): Promise<AgentWidgetMeta[]> {
  const store = agentStoreOf(prefs, ctx.tenantId)
  const starter = !opts.customised && !store.starter_dismissed && (await starterBelongsOnDefault(ctx))
  return agentWidgetMetas(store, starter)
}

/** My agent widgets on Home (REST / MCP): my own ones and the starter tile (default_on: on my default layout). */
export async function listMyAgentWidgets(ctx: ServiceContext): Promise<AgentWidgetMeta[]> {
  const { prefs } = await readStore(ctx)
  const saved = asObject(asObject(prefs.home_layout)[ctx.tenantId])
  return agentWidgetExtras(ctx, prefs, { customised: Array.isArray(saved.items) })
}

/* ── Writes ──────────────────────────────────────────────────────────── */

function invalid(message: string, issues?: Array<{ path: string; message: string }>): never {
  throw ServiceError.validation(message, issues)
}

function parseInput<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) invalid('Invalid agent widget', parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })))
  return parsed.data
}

function configFor(type: HomeAgentWidgetType, raw: unknown): WidgetConfig {
  const parsed = parseHomeAgentConfig(type, raw ?? {})
  if (!parsed.ok) invalid(`Invalid agent widget settings: ${parsed.message}`)
  return parsed.config
}

/**
 * Add an agent insight widget to my Home (goes last; applyAgentWidgets
 * places it). Saving a scope I may not use is allowed — the widget then
 * explains why it shows nothing — since access can change either way.
 */
export async function addAgentWidget(ctx: ServiceContext, input: unknown): Promise<{ widget: AgentWidgetMeta }> {
  const body = parseInput(addAgentWidgetInputSchema, input)
  const config = configFor(body.type, body.config)
  const { db, prefs, store } = await readStore(ctx)
  const own = store.widgets.filter((w) => w.key !== AGENT_STARTER_KEY)
  if (own.length >= MAX_HOME_AGENT_WIDGETS) invalid(`You can add at most ${MAX_HOME_AGENT_WIDGETS} agent widgets to your Home. Remove one first.`)
  const def = agentWidgetDef(body.type)
  const widget: HomeAgentWidget = {
    key: newAgentWidgetKey(new Set(store.widgets.map((w) => w.key))), type: body.type, title: body.title?.trim() || null, config,
    w: body.w ?? def.w, h: body.h ?? def.h, added_at: new Date().toISOString(),
  }
  await writeStore(ctx, db, prefs, { ...store, widgets: [...store.widgets, widget] })
  return { widget: agentWidgetMeta(widget) }
}

/** Rename, resize or change the settings of one of my agent widgets (the starter tile too: its settings are then kept). */
export async function updateAgentWidget(ctx: ServiceContext, key: string, input: unknown): Promise<AgentWidgetMeta> {
  const body = parseInput(updateAgentWidgetInputSchema, input)
  const { db, prefs, store } = await readStore(ctx)
  const current = key === AGENT_STARTER_KEY ? starterWidget(store) : store.widgets.find((w) => w.key === key)
  if (!current) throw ServiceError.notFound('Widget not found')
  const next: HomeAgentWidget = { ...current }
  if (body.title !== undefined) next.title = body.title?.trim() || null
  if (body.config !== undefined) next.config = configFor(current.type, body.config)
  if (body.w !== undefined) next.w = body.w
  if (body.h !== undefined) next.h = body.h
  const widgets = store.widgets.some((w) => w.key === key) ? store.widgets.map((w) => (w.key === key ? next : w)) : [...store.widgets, next]
  await writeStore(ctx, db, prefs, { ...store, widgets })
  return agentWidgetMeta(next, { starter: key === AGENT_STARTER_KEY })
}

/**
 * Remove one of my agent widgets (also from my saved layout). The starter
 * tile: its settings are dropped and it is never offered on my default
 * layout again (Add widget → Agents still adds a new KPIs widget). Idempotent.
 */
export async function removeAgentWidget(ctx: ServiceContext, key: string): Promise<{ removed: boolean }> {
  const { db, prefs, store } = await readStore(ctx)
  const isStarter = key === AGENT_STARTER_KEY
  if (!isStarter && !store.widgets.some((w) => w.key === key)) return { removed: false }
  const nextPrefs = { ...prefs }
  const layouts = asObject(prefs.home_layout)
  const saved = asObject(layouts[ctx.tenantId])
  if (Array.isArray(saved.items) || Array.isArray(saved.hidden)) {
    const id = agentGridId(key)
    layouts[ctx.tenantId] = {
      ...saved,
      items: (Array.isArray(saved.items) ? saved.items : []).filter((i: any) => i?.id !== id),
      hidden: (Array.isArray(saved.hidden) ? saved.hidden : []).filter((h: unknown) => h !== id),
    }
    nextPrefs.home_layout = layouts
  }
  await writeStore(ctx, db, nextPrefs, { widgets: store.widgets.filter((w) => w.key !== key), starter_dismissed: store.starter_dismissed || isStarter })
  return { removed: true }
}

/* ── Reading one widget ──────────────────────────────────────────────── */

export interface AgentWidgetData {
  id: string
  type: HomeAgentWidgetType | null
  title: string
  /** The widget's data (as an app page's), or { type: 'empty', reason } — a scope I may not use, or the widget was removed. */
  data: AgentInsightWidgetData | { type: 'empty'; reason: string }
}

/**
 * One of my Home agent widgets, read now with my own scope (the server
 * decides what I may see; agentInsightWidget turns a refused scope into an
 * explanation). A removed widget answers an empty widget saying so.
 */
export async function getAgentWidgetData(ctx: ServiceContext, gridId: string): Promise<AgentWidgetData> {
  actor(ctx)
  const parsed = parseAgentGridId(gridId)
  if (!parsed) throw ServiceError.validation('Agent widget ids are agent:<key>')
  const { store } = await readStore(ctx)
  const widget = parsed.key === AGENT_STARTER_KEY ? starterWidget(store) : store.widgets.find((w) => w.key === parsed.key)
  if (!widget) return { id: gridId, type: null, title: 'Agent widget', data: { type: 'empty', reason: 'This widget was removed from your Home.' } }
  const data = await agentInsightWidget(ctx, widget.type, widget.config)
  return { id: gridId, type: widget.type, title: widget.title || agentWidgetDef(widget.type).title, data: data as AgentWidgetData['data'] }
}

/* ── Settings choices ────────────────────────────────────────────────── */

export interface AgentWidgetOptions {
  /** Each scope, whether I may use it now, and why not. */
  scopes: Array<{ scope: InsightScope; label: string; allowed: boolean; reason: string | null }>
  /** Teams I may pick for scope "team": the ones I lead; every team when I may read the workspace. */
  teams: Array<{ id: string; name: string }>
  /** Agents I may see (View agents), for "Only this agent". */
  agents: Array<{ id: string; name: string }>
}

/** What the Home agent widget settings offer me (the same rules the data read enforces). */
export async function getAgentWidgetOptions(ctx: ServiceContext): Promise<AgentWidgetOptions> {
  actor(ctx)
  const db = (await serviceRoleClient(ctx)) as any
  const facts = await scopeFacts(ctx, db)
  const scopes = INSIGHT_SCOPES.map((scope) => {
    const team = scope === 'team' ? (facts.access.workspace ? 'any' : facts.ledTeams[0] ?? null) : null
    const decision = scope === 'team' && !team ? { ok: false as const, reason: 'Only team leads and people who may see the whole workspace can pick a team' } : decideScope(scope, facts, team)
    return { scope, label: INSIGHT_SCOPE_LABELS[scope], allowed: decision.ok, reason: decision.ok ? null : decision.reason }
  })
  let teamQuery = db.from('teams').select('id, name').eq('tenant_id', ctx.tenantId)
  if (!facts.access.workspace) teamQuery = teamQuery.in('id', facts.ledTeams.length ? [...facts.ledTeams] : ['00000000-0000-0000-0000-000000000000'])
  const [teamRows, agentRows, hidden] = await Promise.all([
    teamQuery.order('name').limit(500),
    hasPerm(ctx, 'agents.view') ? db.from('agents').select('id, name').eq('tenant_id', ctx.tenantId).order('name').limit(500) : Promise.resolve({ data: [], error: null }),
    hasPerm(ctx, 'agents.view') ? deniedObjectIds(ctx, 'agent', 'view') : Promise.resolve(new Set<string>()),
  ])
  if (teamRows.error) throw dbError(teamRows.error)
  if (agentRows.error) throw dbError(agentRows.error)
  return {
    scopes,
    teams: ((teamRows.data ?? []) as any[]).map((t) => ({ id: String(t.id), name: String(t.name ?? 'Team') })),
    agents: ((agentRows.data ?? []) as any[]).filter((a) => !hidden.has(String(a.id))).map((a) => ({ id: String(a.id), name: String(a.name ?? 'Agent') })),
  }
}
