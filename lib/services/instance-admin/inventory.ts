import {
  INSTANCE_DATASET_COLUMNS, INVENTORY_VIEW_ACTION, projectRow,
  type InstanceDatasetParams, type InstanceInventoryDataset,
} from '@/lib/instance-admin/schema'
import { NODE_CATALOG } from '@/lib/workflow-schema'
import { ServiceError } from '../context'
import { instanceDb, type InstanceAdmin } from './access'
import { like, paging, sortRows, userNames, type InstancePage } from './reads'

/**
 * A workspace's asset inventory for instance admins: the NAMES of its
 * workflows, forms, data tables, apps, reports, agents, integrations,
 * packages and email templates, with operational metadata (status,
 * versions, counts, last run / submission / test, who made it and when).
 *
 * Never content. Every query below lists its columns (INVENTORY_SELECT —
 * __tests__/instance-admin-inventory.test.ts pins them), and every row
 * leaves through projectRow(). Never selected: workflow nodes / edges /
 * trigger configs / variables, form fields / layouts / defaults, report and
 * integration configs, connector credentials, agent prompts and tools,
 * email subjects and bodies, extension config and secrets, package
 * manifests, data table rows, form submission values, file names. Content
 * tables (runs, submissions, rows) are only ever counted, plus the time of
 * a form's latest submission. Files are a count and a total size (on the
 * Assets summary), never names: a file name can be content.
 *
 * The one exception to "no schema": a data table's column definitions are
 * read to COUNT them (PostgREST cannot return a jsonb array's length); the
 * definitions never leave this module.
 *
 * Callers check the instance admin first. Each view is recorded in the
 * instance admin trail (recordInventoryView); a read is not an on-behalf
 * action, so the workspace's own audit log is not written.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped service-role rows */

/** The exact column list read from each table (tests assert these: content must not creep in). */
export const INVENTORY_SELECT = {
  workflows: 'id, name, is_active, published_version_id, has_unpublished_changes, trigger_type, node_count, last_run_at, created_by, created_at, updated_at',
  workflow_versions: 'id, version_number',
  forms: 'id, name, version, created_by, created_at, updated_at',
  form_design_drafts: 'form_id',
  form_anonymous_access: 'form_id, enabled',
  form_submissions_latest: 'created_at',
  custom_tables: 'id, name, slug, columns, created_by, created_at, updated_at',
  apps: 'id, name, slug, published_version, published_at, has_draft_changes, created_by, created_at, updated_at',
  app_audience: 'app_id',
  reports: 'id, name, category, is_shared, last_run_at, created_by, created_at, updated_at',
  agents: 'id, name, model, is_active, version, created_by, created_at, updated_at',
  integrations: 'id, name, type, is_active, last_test_status, last_tested_at, created_by, created_at, updated_at',
  tenant_connectors: 'integration_id, connector_key, is_enabled',
  package_installs: 'id, name, slug, version, source, status, installed_by, installed_at, updated_at',
  tenant_extensions: 'extension_id, enabled, enabled_by, enabled_at, created_at, updated_at',
  email_templates: 'id, name, is_default, created_by, created_at, updated_at',
  /** Counts (head requests) select only the id. */
  count: 'id',
} as const

/**
 * Definitions read ONLY to count them (steps by kind, form fields and pages,
 * app pages and widgets), one asset at a time for the shown page. They never
 * leave this module: the count functions return numbers and a breakdown of
 * step KINDS (catalog categories), never configuration.
 */
export const COUNT_ONLY_SELECT = {
  workflow_nodes: 'nodes',
  form_definition: 'fields, layout',
  app_page_layouts: 'layout',
} as const

const NODE_CATEGORY = new Map<string, string>(NODE_CATALOG.map((n) => [n.type, n.category]))
const STRUCTURAL = new Set(['trigger', 'section'])

/** Actions of a workflow: every box except triggers, sections and End Workflow; plus a breakdown by kind. */
export function countWorkflowActions(nodes: unknown): { actions: number; action_breakdown: string } {
  const list = Array.isArray(nodes) ? nodes : []
  const kinds = new Map<string, number>()
  let actions = 0
  for (const n of list as Row[]) {
    const type = String(n?.type ?? '')
    const category = NODE_CATEGORY.get(type) ?? 'action'
    if (STRUCTURAL.has(category) || type === 'end_workflow') continue
    actions++
    kinds.set(category, (kinds.get(category) ?? 0) + 1)
  }
  const breakdown = [...kinds.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')
  return { actions, action_breakdown: breakdown }
}

/** Fields and pages of a form (a form without steps or tabs is one page). */
export function countFormParts(fields: unknown, layout: unknown): { fields: number; pages: number } {
  const pages = layout && typeof layout === 'object' && Array.isArray((layout as Row).pages) ? (layout as Row).pages.length : 1
  return { fields: Array.isArray(fields) ? fields.length : 0, pages: Math.max(1, pages) }
}

/** Widgets on an app's pages. */
export function countAppWidgets(layouts: unknown[]): number {
  return layouts.reduce<number>((sum, l) => sum + (l && typeof l === 'object' && Array.isArray((l as Row).widgets) ? (l as Row).widgets.length : 0), 0)
}

const DAY = 86_400_000
/** Assets read per kind (a workspace with more is cut, with a note). */
const CAP = 2000
/** Per-row counts (runs, submissions, rows) for every row only up to this many rows; else for the shown page. */
const ALL_COUNTS_MAX = 200
const MISSING = /does not exist|schema cache|relation|could not find/i

type Row = Record<string, any>

interface Spec {
  /** Base rows of the workspace (search applied when it can be in the database). */
  load: (db: any, workspaceId: string, q: string | undefined) => Promise<{ rows: Row[]; error?: string }>
  /** Cheap, whole-list lookups (versions, drafts, audiences, connectors). */
  enrich?: (db: any, workspaceId: string, rows: Row[]) => Promise<Row[]>
  /** Per-row counts (index-backed head requests). */
  counts?: { keys: readonly string[]; fn: (db: any, workspaceId: string, row: Row) => Promise<Row> }
  defaultSort: { key: string; dir: 'asc' | 'desc' }
}

async function base(db: any, table: string, columns: string, workspaceId: string, q: string | undefined): Promise<{ rows: Row[]; error?: string }> {
  let query = db.from(table).select(columns).eq('tenant_id', workspaceId)
  if (q) query = query.ilike('name', like(q))
  const { data, error } = await query.order('name', { ascending: true }).limit(CAP)
  if (error) return { rows: [], error: String(error.message ?? error) }
  return { rows: (data ?? []) as Row[] }
}

async function head(db: any, table: string, build: (q: any) => any): Promise<number | null> {
  const { count, error } = await build(db.from(table).select(INVENTORY_SELECT.count, { count: 'exact', head: true }))
  return error ? null : Number(count ?? 0)
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

const since30 = () => new Date(Date.now() - 30 * DAY).toISOString()

const SPECS: Record<InstanceInventoryDataset, Spec> = {
  inventory_workflows: {
    load: (db, ws, q) => base(db, 'workflows', INVENTORY_SELECT.workflows, ws, q),
    enrich: async (db, ws, rows) => {
      const ids = [...new Set(rows.map((r) => r.published_version_id).filter(Boolean))]
      const versions = new Map<string, number>()
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await db.from('workflow_versions').select(INVENTORY_SELECT.workflow_versions).eq('tenant_id', ws).in('id', ids.slice(i, i + 200))
        for (const v of (data ?? []) as Row[]) versions.set(v.id, Number(v.version_number))
      }
      return rows.map((r) => ({
        ...r, status: r.is_active ? 'Active' : 'Paused', version: r.published_version_id ? versions.get(r.published_version_id) ?? null : null,
        draft_changes: Boolean(r.has_unpublished_changes), steps: Number(r.node_count ?? 0),
      }))
    },
    counts: {
      keys: ['runs_30d', 'errors_30d', 'actions', 'action_breakdown'],
      fn: async (db, ws, r) => {
        const from = since30()
        const [runs, errors, def] = await Promise.all([
          head(db, 'workflow_runs', (q) => q.eq('tenant_id', ws).eq('workflow_id', r.id).gte('started_at', from)),
          head(db, 'workflow_runs', (q) => q.eq('tenant_id', ws).eq('workflow_id', r.id).eq('status', 'failed').gte('started_at', from)),
          db.from('workflows').select(COUNT_ONLY_SELECT.workflow_nodes).eq('tenant_id', ws).eq('id', r.id).maybeSingle(),
        ])
        const counted = def.data ? countWorkflowActions(def.data.nodes) : { actions: null, action_breakdown: null }
        return { runs_30d: runs, errors_30d: errors, ...counted }
      },
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_forms: {
    load: (db, ws, q) => base(db, 'forms', INVENTORY_SELECT.forms, ws, q),
    enrich: async (db, ws, rows) => {
      const [drafts, links] = await Promise.all([
        db.from('form_design_drafts').select(INVENTORY_SELECT.form_design_drafts).eq('tenant_id', ws).limit(5000),
        db.from('form_anonymous_access').select(INVENTORY_SELECT.form_anonymous_access).eq('tenant_id', ws).limit(5000),
      ])
      const draft = new Set(((drafts.data ?? []) as Row[]).map((d) => d.form_id))
      const open = new Set(((links.data ?? []) as Row[]).filter((l) => l.enabled).map((l) => l.form_id))
      return rows.map((r) => ({ ...r, status: draft.has(r.id) ? 'Draft changes' : 'Published', public_link: open.has(r.id) }))
    },
    counts: {
      keys: ['submissions', 'last_submission_at', 'fields', 'pages'],
      fn: async (db, ws, r) => {
        const [submissions, latest, def] = await Promise.all([
          head(db, 'form_submissions', (q) => q.eq('tenant_id', ws).eq('form_id', r.id)),
          db.from('form_submissions').select(INVENTORY_SELECT.form_submissions_latest).eq('tenant_id', ws).eq('form_id', r.id).order('created_at', { ascending: false }).limit(1),
          db.from('forms').select(COUNT_ONLY_SELECT.form_definition).eq('tenant_id', ws).eq('id', r.id).maybeSingle(),
        ])
        const parts = def.data ? countFormParts(def.data.fields, def.data.layout) : { fields: null, pages: null }
        return { submissions, last_submission_at: ((latest.data ?? []) as Row[])[0]?.created_at ?? null, ...parts }
      },
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_data_tables: {
    load: async (db, ws, q) => {
      const r = await base(db, 'custom_tables', INVENTORY_SELECT.custom_tables, ws, q)
      // Count the column definitions here and drop them: they never leave this module.
      return { ...r, rows: r.rows.map(({ columns, ...rest }) => ({ ...rest, columns: Array.isArray(columns) ? columns.length : 0 })) }
    },
    counts: {
      keys: ['rows'],
      fn: async (db, ws, r) => ({ rows: await head(db, 'custom_table_rows', (q) => q.eq('tenant_id', ws).eq('table_id', r.id)) }),
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_apps: {
    load: (db, ws, q) => base(db, 'apps', INVENTORY_SELECT.apps, ws, q),
    enrich: async (db, ws, rows) => {
      const { data } = await db.from('app_audience').select(INVENTORY_SELECT.app_audience).eq('tenant_id', ws).limit(20_000)
      const audience = new Map<string, number>()
      for (const a of (data ?? []) as Row[]) audience.set(a.app_id, (audience.get(a.app_id) ?? 0) + 1)
      return rows.map((r) => ({
        ...r, audience: audience.get(r.id) ?? 0,
        status: r.published_version ? (r.has_draft_changes ? 'Published, draft changes' : 'Published') : 'Draft',
      }))
    },
    counts: {
      keys: ['pages', 'widgets'],
      fn: async (db, ws, r) => {
        const { data, error } = await db.from('app_pages').select(COUNT_ONLY_SELECT.app_page_layouts).eq('tenant_id', ws).eq('app_id', r.id).limit(500)
        if (error) return { pages: null, widgets: null }
        const layouts = ((data ?? []) as Row[]).map((p) => p.layout)
        return { pages: layouts.length, widgets: countAppWidgets(layouts) }
      },
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_reports: {
    load: (db, ws, q) => base(db, 'reports', INVENTORY_SELECT.reports, ws, q),
    enrich: async (_db, _ws, rows) => rows.map((r) => ({ ...r, type: r.category ?? null, status: r.is_shared ? 'Shared' : 'Private' })),
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_agents: {
    load: (db, ws, q) => base(db, 'agents', INVENTORY_SELECT.agents, ws, q),
    enrich: async (_db, _ws, rows) => rows.map((r) => ({ ...r, type: r.model ?? null, status: r.is_active ? 'Active' : 'Paused' })),
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_integrations: {
    load: (db, ws, q) => base(db, 'integrations', INVENTORY_SELECT.integrations, ws, q),
    enrich: async (db, ws, rows) => {
      const { data } = await db.from('tenant_connectors').select(INVENTORY_SELECT.tenant_connectors).eq('tenant_id', ws).limit(5000)
      const byIntegration = new Map<string, Row>()
      for (const c of (data ?? []) as Row[]) if (c.integration_id) byIntegration.set(c.integration_id, c)
      return rows.map((r) => {
        const conn = byIntegration.get(r.id)
        const on = Boolean(r.is_active) && (conn ? conn.is_enabled !== false : true)
        return { ...r, connector: conn?.connector_key ?? null, status: on ? 'Active' : 'Disabled' }
      })
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_packages: {
    load: async (db, ws, q) => {
      const [pk, ext] = await Promise.all([
        db.from('package_installs').select(INVENTORY_SELECT.package_installs).eq('tenant_id', ws).limit(CAP),
        db.from('tenant_extensions').select(INVENTORY_SELECT.tenant_extensions).eq('tenant_id', ws).limit(CAP),
      ])
      if (pk.error && ext.error) return { rows: [], error: String(pk.error.message ?? pk.error) }
      const rows: Row[] = [
        ...((pk.data ?? []) as Row[]).map((p) => ({
          id: p.id, name: p.name ?? p.slug, type: 'Package', version: p.version ?? null, source: p.source ?? null, status: p.status ?? null,
          created_by: p.installed_by ?? null, created_at: p.installed_at ?? null, updated_at: p.updated_at ?? null,
        })),
        ...((ext.data ?? []) as Row[]).map((e) => ({
          id: `extension:${e.extension_id}`, name: e.extension_id, type: 'Extension', version: null, source: 'Extension', status: e.enabled ? 'Enabled' : 'Disabled',
          created_by: e.enabled_by ?? null, created_at: e.enabled_at ?? e.created_at ?? null, updated_at: e.updated_at ?? null,
        })),
      ]
      const t = q?.toLowerCase()
      return { rows: t ? rows.filter((r) => String(r.name ?? '').toLowerCase().includes(t)) : rows }
    },
    defaultSort: { key: 'name', dir: 'asc' },
  },
  inventory_email_templates: {
    load: (db, ws, q) => base(db, 'email_templates', INVENTORY_SELECT.email_templates, ws, q),
    enrich: async (_db, _ws, rows) => rows.map((r) => ({ ...r, is_default: Boolean(r.is_default) })),
    defaultSort: { key: 'name', dir: 'asc' },
  },
}

/** The workspace (404 when there is none). */
export async function inventoryWorkspace(workspaceId: string | undefined): Promise<{ id: string; name: string }> {
  if (!workspaceId) throw ServiceError.validation('Give workspace_id')
  const { data } = await (instanceDb() as any).from('tenants').select('id, name').eq('id', workspaceId).maybeSingle()
  if (!data) throw ServiceError.notFound('No such workspace')
  return { id: data.id, name: data.name }
}

/** One page of a workspace's inventory of one kind (callers check the instance admin and record the view first). */
export async function listInventory(dataset: InstanceInventoryDataset, params: InstanceDatasetParams): Promise<InstancePage> {
  const workspaceId = params.workspace_id
  if (!workspaceId) throw ServiceError.validation('Give workspace_id')
  const spec = SPECS[dataset]
  const db = instanceDb() as any
  const { limit, offset } = paging(params)
  const loaded = await spec.load(db, workspaceId, params.q)
  if (loaded.error) {
    if (MISSING.test(loaded.error)) return { dataset, rows: [], total: 0, limit, offset, note: 'Not available on this instance (a migration is not applied).' }
    throw new Error(`${dataset}: ${loaded.error}`)
  }
  const truncated = loaded.rows.length >= CAP
  let rows = spec.enrich ? await spec.enrich(db, workspaceId, loaded.rows) : loaded.rows
  const people = await userNames(rows.map((r) => r.created_by).filter(Boolean))
  rows = rows.map((r) => ({
    ...r, workspace_id: workspaceId,
    created_by: r.created_by ? people.get(r.created_by)?.name ?? 'Former member' : null,
    created_by_email: r.created_by ? people.get(r.created_by)?.email ?? null : null,
  }))
  if (params.status) { const s = params.status.toLowerCase(); rows = rows.filter((r) => String(r.status ?? '').toLowerCase() === s) }

  const keys = new Set(INSTANCE_DATASET_COLUMNS[dataset].map((c) => c.key))
  let sort = params.sort && keys.has(params.sort) ? params.sort : spec.defaultSort.key
  let dir = params.sort && keys.has(params.sort) ? (params.dir ?? 'asc') : spec.defaultSort.dir
  let note: string | undefined
  const counts = spec.counts
  const withCounts = async (list: Row[]): Promise<Row[]> => counts ? mapLimit(list, 10, async (r) => ({ ...r, ...(await counts.fn(db, workspaceId, r)) })) : list
  if (counts && counts.keys.includes(sort)) {
    if (rows.length <= ALL_COUNTS_MAX) rows = await withCounts(rows)
    else {
      note = `Sorting by ${sort.replace(/_/g, ' ')} needs ${ALL_COUNTS_MAX} assets or fewer: search to narrow the list.`
      sort = spec.defaultSort.key; dir = spec.defaultSort.dir
    }
  }
  const sorted = sortRows(rows, sort, dir)
  let pageRows = sorted.slice(offset, offset + limit)
  if (counts && !counts.keys.every((k) => k in (pageRows[0] ?? {}))) pageRows = await withCounts(pageRows)
  if (truncated) note = [note, `Only the first ${CAP} assets are listed: search to narrow.`].filter(Boolean).join(' ')
  return {
    dataset, rows: pageRows.map((r) => projectRow(dataset, r)), total: sorted.length, limit, offset,
    ...(truncated ? { truncated: true } : {}), ...(note ? { note } : {}),
  }
}

/* ── Audit: who viewed which workspace's inventory ─────────────────────── */

/** A repeat view (paging, sorting, the next tab) within this window is one view. */
const VIEW_WINDOW_MS = 10 * 60_000
const VIEW_REASON = 'Viewed the asset inventory (names and operational metadata; no content)'

export class InventoryAuditUnavailable extends ServiceError {
  constructor() {
    super('internal', 'The asset inventory is switched off until the instance admin audit table exists: apply migration 20270129090000_instance_admin.sql', { status: 503 })
  }
}

/**
 * Record an inventory view in the instance admin trail (action
 * `inventory.view`, the workspace, the kind) before anything is read: when
 * it cannot be recorded, nothing is shown. One row per admin, workspace and
 * kind every 10 minutes (paging and sorting are the same view). Not written
 * to the workspace's own audit log: viewing is not an on-behalf action.
 */
export async function recordInventoryView(admin: InstanceAdmin, dataset: InstanceInventoryDataset, workspace: { id: string; name: string }, params: InstanceDatasetParams): Promise<void> {
  const db = instanceDb() as any
  const kind = dataset.replace(/^inventory_/, '')
  const recent = await db.from('instance_admin_audit').select('id')
    .eq('admin_user_id', admin.userId).eq('action', INVENTORY_VIEW_ACTION).eq('target_tenant_id', workspace.id).eq('target_id', kind)
    .gte('created_at', new Date(Date.now() - VIEW_WINDOW_MS).toISOString()).limit(1)
  if (recent.error) {
    if (MISSING.test(recent.error.message ?? '') || recent.error.code === '42P01' || recent.error.code === 'PGRST205') throw new InventoryAuditUnavailable()
    throw new Error(`instance_admin_audit: ${recent.error.message}`)
  }
  if ((recent.data ?? []).length) return
  const { error } = await db.from('instance_admin_audit').insert({
    created_at: new Date().toISOString(), admin_user_id: admin.userId, admin_email: admin.email, action: INVENTORY_VIEW_ACTION, target_tenant_id: workspace.id, target_user_id: null,
    target_type: 'inventory', target_id: kind, target_label: `${workspace.name} · ${kind.replace(/_/g, ' ')}`.slice(0, 320), reason: VIEW_REASON, outcome: 'ok',
    detail: { kind, ...(params.q ? { search: params.q.slice(0, 200) } : {}) }, via: admin.via,
  })
  if (error) {
    if (MISSING.test(error.message ?? '') || error.code === '42P01' || error.code === 'PGRST205') throw new InventoryAuditUnavailable()
    throw new Error(`instance_admin_audit: ${error.message}`)
  }
}
