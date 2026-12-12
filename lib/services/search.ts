/**
 * Global search (header search box) and data-row search, run server-side
 * as the signed-in user.
 *
 * Every object type a person can open is searched by name (ILIKE; the large
 * tables have pg_trgm indexes), at most `limit + 1` rows per type so a
 * section knows whether it has more, all types in parallel. Each section is
 * gated on the permission of the area it links to and filtered to the
 * current workspace explicitly (RLS still applies on the caller's client;
 * the tables without client SELECT grants are read with the service client
 * and scoped here the way their own services scope them). Sections come
 * back in display order with Forms first; within a section, an exact name
 * match ranks first, then prefix and word matches, then the rest by
 * recency (lib/search/rank).
 *
 * Apps: the apps the person may open (the Apps menu's rule), and each app's
 * pages and menu entries as its navigation shows them to that person — one
 * read of the apps and their stored navigation per search, matched here by
 * entry label and app name (lib/services/apps listAppsWithNavigation).
 *
 * Navigation shortcuts, docs and gallery entries are static and public, so
 * the search box filters them in the browser (lib/search/pages).
 */

import { formDesignerHref } from '@/lib/forms/designer-links'
import { escapeLikePattern } from '@/lib/utils'
import { formPageOf } from '@/lib/forms/form-page'
import { matchScore, rankByMatch } from '@/lib/search/rank'
import { getDb, hasPerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { authorizeFileDownload, fileAuthzBatch } from './form-files'
import { filterVisibleTaskIds, hasTaskOversight } from '@/lib/task-authz'
import { bypassesGrants, deniedObjectIds, type AccessObjectType } from './object-access'
import { listAppsWithNavigation, type AppWithNavigation } from './apps'
import { searchApps } from '@/lib/apps/access'
import type { NavSearchEntry } from '@/lib/apps/nav-search'

/* eslint-disable @typescript-eslint/no-explicit-any -- search rows */

const TASK_STATUSES: Record<string, string> = {
  todo: 'To Do', in_progress: 'In Progress', blocked: 'Blocked', completed: 'Completed', cancelled: 'Cancelled',
}
const TASK_PRIORITIES: Record<string, string> = {
  critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', none: 'None',
}
const TASK_COLUMNS = 'id, title, status, priority, due_date, tags, assignee:users!tasks_assignee_id_fkey(display_name)'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Display order of the sections (Forms first). */
export const SEARCH_SECTIONS = [
  { key: 'forms', label: 'Forms' },
  { key: 'apps', label: 'Apps' },
  { key: 'app_pages', label: 'App pages and menus' },
  { key: 'tasks', label: 'Tasks' },
  { key: 'requests', label: 'My requests' },
  { key: 'workflows', label: 'Workflows' },
  { key: 'runs', label: 'Workflow runs' },
  { key: 'tables', label: 'Data tables' },
  { key: 'rows', label: 'Data rows' },
  { key: 'reports', label: 'Reports' },
  { key: 'rules', label: 'Business rules' },
  { key: 'email_templates', label: 'Email templates' },
  { key: 'agents', label: 'Agents' },
  { key: 'integrations', label: 'Integrations' },
  { key: 'custom_steps', label: 'Custom steps' },
  { key: 'packages', label: 'Packages' },
  { key: 'retention', label: 'Retention policies' },
  { key: 'submissions', label: 'Form submissions' },
  { key: 'files', label: 'Files' },
  { key: 'teams', label: 'Teams' },
  { key: 'people', label: 'People' },
] as const

export type SearchSectionKey = (typeof SEARCH_SECTIONS)[number]['key']

export type SearchHitKind =
  | 'form' | 'form_page' | 'task' | 'workflow' | 'schedule' | 'run' | 'table' | 'row' | 'report' | 'rule'
  | 'email_template' | 'agent' | 'integration' | 'connector' | 'reference' | 'mcp_server' | 'custom_step'
  | 'package' | 'retention_policy' | 'submission' | 'file' | 'team' | 'person' | 'app' | 'app_page'

export interface SearchHit {
  kind: SearchHitKind
  id: string
  title: string
  subtitle?: string
  /** Short right-hand detail (a due date…). */
  meta?: string
  href: string
  /** Forms: the friendly link (/form/<system name>), used instead of href on a workspace address. */
  friendly_href?: string
  /** The object's tags (tasks, forms, workflows), shown as coloured chips. */
  tags?: string[]
  /** Apps: the app's icon (lucide name or svg:<uuid> uploaded icon) and colour, drawn as its tile. */
  icon?: string | null
  color?: string | null
}

/** `{ tags }` when the row has any (kept off hits without tags). */
function tagsOf(row: { tags?: unknown }): { tags?: string[] } {
  return Array.isArray(row.tags) && row.tags.length ? { tags: row.tags.map(String).slice(0, 10) } : {}
}

export interface SearchSection {
  key: SearchSectionKey
  label: string
  hits: SearchHit[]
  /** More matches than shown (ask again with `section` for up to SEARCH_MORE_LIMIT). */
  more: boolean
}

export interface GlobalSearchResults {
  query: string
  /** Non-empty sections, in display order. */
  sections: SearchSection[]
}

export interface GlobalSearchOptions {
  /** Only this section, with the larger limit ("Show more"). */
  section?: SearchSectionKey
  /** Hits per section (default SEARCH_DEFAULT_LIMIT, max SEARCH_MORE_LIMIT). */
  limit?: number
}

export const SEARCH_DEFAULT_LIMIT = 4
/** App pages and menu entries listed per app (searching an app's name lists its pages). */
export const APP_PAGES_PER_APP = 10
export const SEARCH_MORE_LIMIT = 25

function normalizeQuery(raw: unknown, min = 2): string {
  const q = String(raw ?? '').trim()
  if (q.length < min) throw ServiceError.validation(`Search for at least ${min} characters`)
  return q.slice(0, 200)
}

function keyword(map: Record<string, string>, lowerQ: string): string | null {
  const hit = Object.entries(map).find(([key, label]) => label.toLowerCase().includes(lowerQ) || key.includes(lowerQ))
  return hit ? hit[0] : null
}

function rows(result: { data: unknown; error: { message?: string } | null }) {
  if (result.error) throw dbError(result.error)
  return (result.data ?? []) as Array<Record<string, any>>
}

function shortDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
}

function searchableText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(searchableText).filter(Boolean).join(' ')
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['name', 'title', 'label', 'url']) if (typeof record[key] === 'string') return record[key] as string
    return Object.values(record).map(searchableText).filter(Boolean).join(' ')
  }
  return String(value)
}

const join = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(' · ')
const enc = encodeURIComponent

/**
 * The object (type, id) a hit stands for under object grants, or null when
 * grants don't apply to it. Rows count as their table; API references as
 * their integration.
 */
export function grantObjectOfHit(hit: Pick<SearchHit, 'kind' | 'id'>, row: any): { type: AccessObjectType; id: string } | null {
  switch (hit.kind) {
    // Workflows and forms: only a Personal builder's scope trims them (lib/asset-scope.ts).
    case 'workflow': case 'schedule': return { type: 'workflow', id: String(hit.id) }
    case 'form': case 'form_page': return { type: 'form', id: String(hit.id) }
    case 'submission': return row?.form_id ? { type: 'form', id: String(row.form_id) } : null
    case 'table': return { type: 'data_table', id: String(hit.id) }
    case 'row': return row?.table_id ? { type: 'data_table', id: String(row.table_id) } : null
    case 'report': return { type: 'report', id: String(hit.id) }
    case 'agent': return { type: 'agent', id: String(hit.id) }
    case 'integration': return { type: 'integration', id: String(hit.id) }
    case 'reference': return row?.integration_id ? { type: 'integration', id: String(row.integration_id) } : null
    default: return null
  }
}

/** Security trimming: drop hits on restricted objects the caller holds no grant on (lib/services/object-access). */
export async function trimHitsByGrants(ctx: ServiceContext, hits: SearchHit[], rows: Map<string, any>): Promise<SearchHit[]> {
  if (!hits.length || bypassesGrants(ctx)) return hits
  const objects = hits.map((hit) => grantObjectOfHit(hit, rows.get(hit.id)))
  const types = [...new Set(objects.filter(Boolean).map((o) => o!.type))]
  if (!types.length) return hits
  const denied = new Map<AccessObjectType, Set<string>>()
  await Promise.all(types.map(async (type) => { denied.set(type, await deniedObjectIds(ctx, type, 'view')) }))
  return hits.filter((_, i) => !objects[i] || !denied.get(objects[i]!.type)!.has(objects[i]!.id))
}

/** One section's query: resolves to at most `want` candidate rows. */
type Loader = (want: number) => PromiseLike<{ data: unknown; error: { message?: string } | null }>

interface SectionPlan {
  key: SearchSectionKey
  /** Candidate loaders (merged, deduplicated by kind + id). */
  loaders: Array<{ load: Loader; toHit: (row: any) => SearchHit | null }>
  /** Ranked by name (false: keep the loaders' order, e.g. tasks). */
  rank?: boolean
  /** Async visibility check on the hits (files). */
  filter?: (hits: SearchHit[], rows: Map<string, any>) => Promise<SearchHit[]>
}

export async function globalSearch(ctx: ServiceContext, rawQuery: string, options: GlobalSearchOptions = {}): Promise<GlobalSearchResults> {
  const q = normalizeQuery(rawQuery)
  const db = getDb(ctx) as any
  const tenantId = ctx.tenantId
  // Words in order, anything between ("contract 12" finds "Contract API 12").
  // Escaped: commas/parens break .or() parsing; %/_ are LIKE wildcards.
  const pattern = `%${q.split(/\s+/).filter(Boolean).map(escapeLikePattern).join('%')}%`
  const lowerQ = q.toLowerCase()
  const isId = UUID_RE.test(q)
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? (options.section ? SEARCH_MORE_LIMIT : SEARCH_DEFAULT_LIMIT)) || SEARCH_DEFAULT_LIMIT, 1), SEARCH_MORE_LIMIT)
  // Fetch a few more than shown so ranking can lift an exact match that is
  // not among the most recent, and so `more` is known.
  const want = limit * 2 + 1
  let adminDb: AnySupabaseClient | null = null
  const admin = async () => (adminDb ??= await serviceRoleClient(ctx)) as any
  /** Ids matching a filter, read with the service role (index-friendly); null when there is no service client. */
  const candidateIds = async (table: string, filter: (q: any) => any): Promise<string[] | null> => {
    let client: any
    try { client = await admin() } catch { return null }
    if (!client || client === db) return null
    const { data, error } = await filter(client.from(table).select('id'))
    if (error) return null
    return ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  }

  const can = (permission: string) => hasPerm(ctx, permission)
  const plans: SectionPlan[] = []

  /* Forms: the library (forms.view); people who may only fill forms in find the form pages. */
  if (can('forms.view') || can('forms.submit')) {
    const libraryAccess = can('forms.view')
    plans.push({
      key: 'forms',
      loaders: [{
        load: (n) => db.from('forms').select('id, name, system_name, description, tags, buttons, version, updated_at')
          .eq('tenant_id', tenantId).or(`name.ilike.${pattern},description.ilike.${pattern}`)
          .order('updated_at', { ascending: false }).limit(n),
        toHit: (f) => {
          const page = formPageOf(f.buttons)
          if (!libraryAccess && !page) return null
          return {
            kind: page ? 'form_page' : 'form',
            id: f.id,
            title: f.name,
            subtitle: page ? join('Form page', page.workflow_name && `starts ${page.workflow_name}`) : join(`Form v${f.version ?? 1}`, f.description),
            // Search opens the form to fill in (runtime); only people who can't submit land in the library.
            href: can('forms.submit') ? `/fill/${f.id}` : formDesignerHref(f.id),
            ...tagsOf(f),
            ...(can('forms.submit') && f.system_name ? { friendly_href: `/form/${enc(f.system_name)}` } : {}),
          }
        },
      }],
    })
  }

  /* Apps and their navigation: the apps the person may open (the Apps menu's rule: audience,
     editors, apps.manage; never-published drafts only for editors) and each app's pages and menu
     entries as the app shell shows them to that person (lib/services/apps listAppsWithNavigation).
     One read of the apps and their navigation per search, shared by both sections. */
  if (can('apps.view') || can('apps.manage')) {
    let navigation: Promise<AppWithNavigation[]> | null = null
    const appsNav = () => (navigation ??= listAppsWithNavigation(ctx))
    const fold = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    const terms = fold(q).split(/\s+/).filter(Boolean)
    const matches = (text: string) => { const hay = fold(text); return terms.every((t) => hay.includes(t)) }
    plans.push({
      key: 'apps',
      loaders: [{
        load: async (n) => ({ data: searchApps((await appsNav()).map((a) => a.app), q).slice(0, n), error: null }),
        toHit: (a: AppWithNavigation['app']): SearchHit => {
          const home = `/apps/${enc(a.slug)}${a.home_page ? `/${enc(a.home_page)}` : ''}`
          return {
            kind: 'app', id: a.id, title: a.name,
            subtitle: join(!a.published && 'Draft, not published', a.description || a.subtitle) || 'App',
            // Never published: only its editors find it, and it opens in the builder (the Apps page's Edit).
            href: a.published ? home : `${home}?edit=1`,
            icon: a.icon ?? null, color: a.color ?? null,
            ...tagsOf(a),
          }
        },
      }],
    })
    plans.push({
      key: 'app_pages',
      // Ranked here: entries whose own label matches first, then the pages of apps whose name matches, under their app.
      rank: false,
      loaders: [{
        load: async (n) => {
          const found: Array<{ app: AppWithNavigation['app']; entry: NavSearchEntry; label: number; appScore: number; order: number }> = []
          let order = 0
          for (const { app, entries } of await appsNav()) {
            let taken = 0
            for (const entry of entries) {
              if (taken >= APP_PAGES_PER_APP) break
              if (!matches(`${app.name} ${entry.group ?? ''} ${entry.label}`)) continue
              found.push({ app, entry, label: matchScore(entry.label, q) || (matches(`${entry.group ?? ''} ${entry.label}`) ? 1 : 0), appScore: matchScore(app.name, q), order: order++ })
              taken++
            }
          }
          found.sort((a, b) => b.label - a.label || b.appScore - a.appScore || a.order - b.order)
          return { data: found.slice(0, n), error: null }
        },
        toHit: ({ app, entry }: { app: AppWithNavigation['app']; entry: NavSearchEntry }): SearchHit => ({
          kind: 'app_page', id: `${app.id}:${entry.key}`, title: entry.label,
          subtitle: join(app.name, entry.group ?? 'Menu'),
          href: entry.href,
        }),
      }],
    })
  }

  /* Tasks: title, description, then status / priority keywords; RLS decides which. */
  if (can('tasks.view_own') || can('tasks.view_all')) {
    // ILIKE through the caller's client never uses the trigram index: under RLS, Postgres won't use
    // a non-leakproof operator (~~*) as an index condition, so it scanned the workspace's tasks per
    // keystroke. The service role finds candidate ids with the index (this workspace only); the
    // caller's client then reads those rows, so RLS still decides what is returned.
    const tasksBy = (column: 'title' | 'description') => async (n: number) => {
      const ids = await candidateIds('tasks', (q) => q.eq('tenant_id', tenantId).ilike(column, pattern).is('deleted_at', null).order('created_at', { ascending: false }).limit(n))
      if (ids === null) {
        return db.from('tasks').select(TASK_COLUMNS).eq('tenant_id', tenantId).ilike(column, pattern).is('deleted_at', null)
          .order('created_at', { ascending: false }).limit(n)
      }
      if (!ids.length) return { data: [], error: null }
      return db.from('tasks').select(TASK_COLUMNS).eq('tenant_id', tenantId).in('id', ids).is('deleted_at', null)
        .order('created_at', { ascending: false }).limit(n)
    }
    const status = keyword(TASK_STATUSES, lowerQ)
    const priority = keyword(TASK_PRIORITIES, lowerQ)
    // Sessions read through RLS (tasks_select applies the task visibility rule). A user-bound API
    // key / MCP call reads with the service role, so the same rule is applied here (task-authz
    // TASK VISIBILITY); a credential with no person stays bounded by its permissions.
    const filterVisible = ctx.authKind !== 'session' && Boolean(ctx.actorId) && !hasTaskOversight(ctx.permissions)
    const visibleOnly = (load: (n: number) => any) => async (n: number) => {
      const result = await load(n)
      if (!filterVisible || result?.error || !Array.isArray(result?.data) || !result.data.length) return result
      const visible = await filterVisibleTaskIds(db, { userId: ctx.actorId ?? null, permissions: ctx.permissions, taskIds: result.data.map((t: any) => String(t.id)) })
      return { ...result, data: result.data.filter((t: any) => visible.has(String(t.id))) }
    }
    const toHit = (t: any): SearchHit => ({
      kind: 'task', id: t.id, title: t.title,
      subtitle: join(TASK_STATUSES[t.status] ?? t.status, TASK_PRIORITIES[t.priority] ?? t.priority, t.assignee?.display_name),
      meta: shortDate(t.due_date),
      href: `/tasks/${t.id}`,
      ...tagsOf(t),
    })
    plans.push({
      key: 'tasks',
      loaders: [
        ...(isId ? [{ load: visibleOnly(() => db.from('tasks').select(TASK_COLUMNS).eq('tenant_id', tenantId).eq('id', q).is('deleted_at', null).limit(1)), toHit }] : []),
        { load: visibleOnly(tasksBy('title')), toHit },
        { load: visibleOnly(tasksBy('description')), toHit },
        ...(status ? [{ load: visibleOnly((n: number) => db.from('tasks').select(TASK_COLUMNS).eq('tenant_id', tenantId).is('deleted_at', null).eq('status', status).order('created_at', { ascending: false }).limit(n)), toHit }] : []),
        ...(priority ? [{ load: visibleOnly((n: number) => db.from('tasks').select(TASK_COLUMNS).eq('tenant_id', tenantId).is('deleted_at', null).eq('priority', priority).order('created_at', { ascending: false }).limit(n)), toHit }] : []),
      ],
    })
  }

  /* My requests: processes I started (a form I submitted, a run I started), by title — the
     process view's own rule (the starter may follow their run), scoped to me server-side. */
  if (ctx.actorId && can('forms.submit')) {
    const me = ctx.actorId
    plans.push({
      key: 'requests',
      rank: false,
      loaders: [{
        load: async (n: number) => (await admin()).from('workflow_runs').select('id, title, status, started_at, workflow:workflows(name)')
          .eq('tenant_id', tenantId).eq('started_by', me).ilike('title', pattern).order('started_at', { ascending: false }).limit(n),
        toHit: (r: any): SearchHit => ({
          kind: 'run', id: r.id,
          title: r.title || `${r.workflow?.name ?? 'Process'} request`,
          subtitle: join(r.workflow?.name, r.status),
          meta: shortDate(r.started_at),
          href: `/home/runs/${r.id}`,
        }),
      }],
    })
  }

  if (can('workflows.view')) {
    plans.push({
      key: 'workflows',
      loaders: [{
        load: (n) => db.from('workflows').select('id, name, is_active, trigger_type, has_unpublished_changes, tags')
          .eq('tenant_id', tenantId).ilike('name', pattern).order('updated_at', { ascending: false }).limit(n),
        toHit: (w) => ({
          kind: w.trigger_type === 'schedule' ? 'schedule' : 'workflow',
          id: w.id,
          title: w.name,
          subtitle: join(w.is_active ? 'Active' : 'Draft', w.trigger_type === 'schedule' ? 'Scheduled' : String(w.trigger_type ?? '').replace(/_/g, ' ')),
          href: `/automations/${w.id}`,
          ...tagsOf(w),
        }),
      }],
    })
    plans.push({
      key: 'rules',
      loaders: [{
        load: (n) => db.from('decision_tables').select('id, name, description')
          .eq('tenant_id', tenantId).ilike('name', pattern).order('updated_at', { ascending: false }).limit(n),
        toHit: (r) => ({ kind: 'rule', id: r.id, title: r.name, subtitle: join('Decision table', r.description), href: `/automations/rules/${r.id}` }),
      }],
    })
    plans.push({
      key: 'email_templates',
      loaders: [{
        load: (n) => db.from('email_templates').select('id, name, subject')
          .eq('tenant_id', tenantId).or(`name.ilike.${pattern},subject.ilike.${pattern}`).order('updated_at', { ascending: false }).limit(n),
        toHit: (t) => ({ kind: 'email_template', id: t.id, title: t.name, subtitle: t.subject ? `Subject: ${t.subject}` : 'Email template', href: `/automations/email-templates?open=${t.id}` }),
      }],
    })
  }

  if (can('workflows.view_runs')) {
    const toHit = (r: any): SearchHit => ({
      kind: 'run', id: r.id,
      title: r.title || `${r.workflow?.name ?? 'Workflow'} run`,
      subtitle: join(r.workflow?.name, r.status),
      meta: shortDate(r.started_at),
      href: `/automations/runs/${r.id}`,
    })
    const columns = 'id, title, status, started_at, workflow:workflows(name)'
    plans.push({
      key: 'runs',
      rank: false,
      loaders: [
        ...(isId ? [{ load: () => db.from('workflow_runs').select(columns).eq('tenant_id', tenantId).eq('id', q).limit(1), toHit }] : []),
        { load: async (n: number) => {
          // Index-assisted candidates (see tasksBy); RLS applies to the rows read.
          const ids = await candidateIds('workflow_runs', (q) => q.eq('tenant_id', tenantId).ilike('title', pattern).order('started_at', { ascending: false }).limit(n))
          if (ids === null) return db.from('workflow_runs').select(columns).eq('tenant_id', tenantId).ilike('title', pattern).order('started_at', { ascending: false }).limit(n)
          if (!ids.length) return { data: [], error: null }
          return db.from('workflow_runs').select(columns).eq('tenant_id', tenantId).in('id', ids).order('started_at', { ascending: false }).limit(n)
        }, toHit },
      ],
    })
  }

  if (can('data.view')) {
    plans.push({
      key: 'tables',
      loaders: [{
        load: (n) => db.from('custom_tables').select('id, name, description')
          .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
        toHit: (t) => ({ kind: 'table', id: t.id, title: t.name, subtitle: t.description || 'Data table', href: `/data/${t.id}` }),
      }],
    })
    plans.push({
      key: 'rows',
      rank: false,
      loaders: [{
        // Row content (search_custom_table_rows: the caller's workspace, RLS-checked).
        load: (n) => db.rpc('search_custom_table_rows', { q, lim: n }),
        toHit: (r) => {
          let snippet = ''
          let field = ''
          if (r.data && typeof r.data === 'object') {
            for (const [key, value] of Object.entries(r.data as Record<string, unknown>)) {
              const text = searchableText(value)
              if (text.toLowerCase().includes(lowerQ)) {
                snippet = text.length > 60 ? `${text.slice(0, 60)}…` : text
                field = key
                break
              }
            }
          }
          return {
            kind: 'row', id: r.id,
            title: field ? `${field}: ${snippet || 'Match found'}` : snippet || `Row ${String(r.id).slice(0, 8)}`,
            subtitle: r.table_name ?? 'Table',
            href: `/data/${r.table_id}`,
          }
        },
      }],
    })
  }

  if (can('reports.view')) {
    plans.push({
      key: 'reports',
      loaders: [{
        // Shared reports and the caller's own (as the RLS policy).
        load: (n) => {
          let query = db.from('reports').select('id, name, description, category, is_shared, created_by')
            .eq('tenant_id', tenantId).ilike('name', pattern)
          if (ctx.actorId) query = query.or(`is_shared.eq.true,created_by.eq.${ctx.actorId}`)
          else query = query.eq('is_shared', true)
          return query.order('updated_at', { ascending: false }).limit(n)
        },
        toHit: (r) => ({ kind: 'report', id: r.id, title: r.name, subtitle: join(r.category, r.is_shared ? 'Shared' : 'Private', r.description), href: `/reports/${r.id}` }),
      }],
    })
  }

  if (can('agents.view')) {
    plans.push({
      key: 'agents',
      loaders: [{
        load: (n) => db.from('agents').select('id, name, description, is_active')
          .eq('tenant_id', tenantId).ilike('name', pattern).order('updated_at', { ascending: false }).limit(n),
        toHit: (a) => ({ kind: 'agent', id: a.id, title: a.name, subtitle: join(a.is_active ? 'Active' : 'Inactive', a.description), href: `/agents/${a.id}` }),
      }],
    })
  }

  if (can('integrations.view')) {
    plans.push({
      key: 'integrations',
      loaders: [
        {
          load: (n) => db.from('integrations').select('id, name, type, is_active')
            .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
          toHit: (i) => ({ kind: 'integration', id: i.id, title: i.name, subtitle: join('Integration', i.type, i.is_active ? 'Active' : 'Inactive'), href: `/integrations/${i.id}` }),
        },
        {
          // Never the config / credentials columns.
          load: (n) => db.from('tenant_connectors').select('id, display_name, connector_key, is_enabled')
            .eq('tenant_id', tenantId).or(`display_name.ilike.${pattern},connector_key.ilike.${pattern}`).order('display_name').limit(n),
          toHit: (c) => ({ kind: 'connector', id: c.id, title: c.display_name || c.connector_key, subtitle: join('Connector', c.connector_key, c.is_enabled ? 'Enabled' : 'Disabled'), href: `/integrations?tab=connectors&q=${enc(c.display_name || c.connector_key)}` }),
        },
        {
          load: (n) => db.from('integration_references').select('id, name, integration_id, integration:integrations(name)')
            .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
          toHit: (r) => ({ kind: 'reference', id: r.id, title: r.name, subtitle: join('API reference', r.integration?.name), href: `/integrations/${r.integration_id}` }),
        },
        {
          load: (n) => db.from('mcp_servers').select('id, name, url, is_active')
            .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
          toHit: (m) => ({ kind: 'mcp_server', id: m.id, title: m.name, subtitle: join('MCP server', m.is_active ? 'Active' : 'Inactive'), href: `/integrations?tab=mcp&q=${enc(m.name)}` }),
        },
      ],
    })
  }

  if (can('extensibility.view')) {
    plans.push({
      key: 'custom_steps',
      loaders: [{
        load: (n) => db.from('custom_workflow_activities').select('id, name, key, status, description')
          .eq('tenant_id', tenantId).or(`name.ilike.${pattern},key.ilike.${pattern}`).order('updated_at', { ascending: false }).limit(n),
        toHit: (a) => ({ kind: 'custom_step', id: a.id, title: a.name, subtitle: join('Custom step', a.key, a.status), href: `/extensibility?q=${enc(a.name)}` }),
      }],
    })
  }

  if (can('packages.view')) {
    plans.push({
      key: 'packages',
      loaders: [{
        // packages has no client SELECT grant (lib/services/packages reads it the same way).
        load: async (n) => (await admin()).from('packages').select('id, name, slug, description, latest_version')
          .eq('tenant_id', tenantId).or(`name.ilike.${pattern},slug.ilike.${pattern}`).order('updated_at', { ascending: false }).limit(n),
        toHit: (p) => ({ kind: 'package', id: p.id, title: p.name, subtitle: join('Package', p.latest_version && `v${p.latest_version}`, p.description), href: '/packages' }),
      }],
    })
  }

  if (can('settings.view')) {
    const governance = can('team.change_roles')
    if (governance || can('reports.view')) {
      plans.push({
        key: 'retention',
        loaders: [{
          load: (n) => db.from('retention_policies').select('id, name, policy_mode, duration_value, duration_unit')
            .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
          toHit: (p) => ({
            kind: 'retention_policy', id: p.id, title: p.name,
            subtitle: join('Retention policy', p.duration_value && p.duration_unit && `${p.duration_value} ${p.duration_unit}`, p.policy_mode),
            href: governance ? '/settings/governance?tab=retention' : '/reports/retention',
          }),
        }],
      })
    }
  }

  /* Submissions: one's own, or the workspace's with forms.edit (as lib/services/form-submissions). */
  if (can('forms.submit') && can('forms.view') && (ctx.actorId || can('forms.edit'))) {
    const scoped = async (n: number, match: (query: any) => any) => {
      let query = (await admin()).from('form_submissions').select('id, form_id, form_name, outcome, source, created_at').eq('tenant_id', tenantId)
      if (!can('forms.edit')) query = query.eq('submitted_by', ctx.actorId)
      return match(query).order('created_at', { ascending: false }).limit(n)
    }
    const toHit = (s: any): SearchHit => ({
      kind: 'submission', id: s.id,
      title: s.form_name || 'Form submission',
      subtitle: join('Submission', s.outcome, s.source),
      meta: shortDate(s.created_at),
      href: `/automations/forms?q=${enc(s.form_name ?? '')}&submissions=${s.form_id}`,
    })
    plans.push({
      key: 'submissions',
      rank: false,
      loaders: [
        ...(isId ? [{ load: (n: number) => scoped(n, (query) => query.eq('id', q)), toHit }] : []),
        { load: (n: number) => scoped(n, (query) => query.ilike('form_name', pattern)), toHit },
      ],
    })
  }

  /* Files: uploaded form files by name, each checked like a download (lib/services/form-files). */
  if (ctx.actorId && (can('forms.submit') || can('tasks.view_own') || can('tasks.view_all'))) {
    plans.push({
      key: 'files',
      loaders: [{
        load: async (n) => (await admin()).from('form_files')
          .select('id, tenant_id, name, size, mime_type, status, uploaded_by, context_kind, task_id, submission_id, form_id, created_at')
          .eq('tenant_id', tenantId).in('status', ['pending', 'bound']).ilike('name', pattern)
          .order('created_at', { ascending: false }).limit(n),
        toHit: (f) => ({
          kind: 'file', id: f.id, title: f.name,
          subtitle: join(f.mime_type, f.task_id ? 'Task attachment' : f.submission_id ? 'Form submission file' : 'Upload'),
          meta: shortDate(f.created_at),
          href: f.task_id ? `/tasks/${f.task_id}` : `/attachments/${f.id}`,
        }),
      }],
      filter: async (hits, byId) => {
        // One reporting-lines load and one check per task for all hits (was per hit, each loading every membership).
        const batch = fileAuthzBatch(ctx)
        const allowed = await Promise.all(hits.map((hit) => authorizeFileDownload(ctx, byId.get(hit.id), batch).catch(() => false)))
        return hits.filter((_, i) => allowed[i])
      },
    })
  }

  if (can('team.view_members')) {
    plans.push({
      key: 'teams',
      loaders: [{
        load: (n) => db.from('teams').select('id, name, description')
          .eq('tenant_id', tenantId).ilike('name', pattern).order('name').limit(n),
        toHit: (t) => ({ kind: 'team', id: t.id, title: t.name, subtitle: t.description || 'Team', href: '/team' }),
      }],
    })
    plans.push({
      key: 'people',
      loaders: [{
        load: (n) => db.from('users').select('id, display_name, email')
          .eq('tenant_id', tenantId).is('deleted_at', null).or(`display_name.ilike.${pattern},email.ilike.${pattern}`).order('display_name').limit(n),
        toHit: (m) => ({ kind: 'person', id: m.id, title: m.display_name || m.email, subtitle: m.email, href: '/team' }),
      }],
    })
  }

  const selected = options.section ? plans.filter((plan) => plan.key === options.section) : plans
  const built = await Promise.all(selected.map(async (plan): Promise<SearchSection> => {
    const results = await Promise.all(plan.loaders.map(async (loader) => ({ loader, rows: rows(await loader.load(want)) })))
    const seen = new Set<string>()
    const byId = new Map<string, any>()
    let hits: SearchHit[] = []
    for (const { loader, rows: found } of results) {
      for (const row of found) {
        const hit = loader.toHit(row)
        if (!hit || seen.has(`${hit.kind}:${hit.id}`)) continue
        seen.add(`${hit.kind}:${hit.id}`)
        byId.set(hit.id, row)
        hits.push(hit)
      }
    }
    hits = await trimHitsByGrants(ctx, hits, byId)
    if (plan.rank !== false) hits = rankByMatch(hits, q, (hit) => hit.title)
    if (plan.filter) hits = await plan.filter(hits.slice(0, limit + 1), byId)
    const label = SEARCH_SECTIONS.find((s) => s.key === plan.key)!.label
    return { key: plan.key, label, hits: hits.slice(0, limit), more: hits.length > limit }
  }))

  const order = new Map<string, number>(SEARCH_SECTIONS.map((s, i) => [s.key, i]))
  return {
    query: q,
    sections: built.filter((s) => s.hits.length > 0).sort((a, b) => order.get(a.key)! - order.get(b.key)!),
  }
}

/** Rows whose content matches (data tables list search), up to `limit`. */
export async function searchDataTableRows(ctx: ServiceContext, rawQuery: string, limit = 50) {
  if (!hasPerm(ctx, 'data.view')) throw ServiceError.forbidden("Forbidden: you lack the 'data.view' permission")
  const q = normalizeQuery(rawQuery)
  const { data, error } = await (getDb(ctx) as any).rpc('search_custom_table_rows', { q, lim: Math.min(Math.max(Math.trunc(limit) || 50, 1), 200) })
  if (error) throw dbError(error)
  const found = (data ?? []) as Array<{ id: string; table_id: string; data: Record<string, unknown>; table_name: string }>
  // Rows of restricted tables the caller holds no grant on are trimmed.
  const denied = await deniedObjectIds(ctx, 'data_table', 'view')
  return denied.size ? found.filter((r) => !denied.has(String(r.table_id))) : found
}
