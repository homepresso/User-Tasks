/**
 * Where-used for the parts of an item an edit may remove: a data table's
 * columns (workflows that write / match / filter / read them, forms whose
 * lookups / option sources / Data table fields use them, reports on the
 * table, other tables' lookup columns) and a form's fields (workflows whose
 * Form submitted trigger or User Task links the form and read the field).
 *
 * Used to warn BEFORE a removal (the Agent's confirmation card) and in the
 * write result (MCP data_tables_update_schema). Workflow drafts are scanned
 * (what the next publish carries); reads are tenant-filtered.
 *
 * Object grants: reports and data tables the viewer may not see are never
 * named — trimDependents drops them and returns how many there were, and
 * describeDependents says "1 restricted item" instead.
 */

import { dataTableIdOf } from '@/lib/workflow-table-refs'
import { formTableUses } from './form-integrity'
import { keysetAll } from '@/lib/jobs/keyset-pages'
import type { ServiceContext } from './context'
import { deniedObjectIds } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow / form / report JSON */

export interface Dependent {
  kind: 'workflow' | 'form' | 'report' | 'data_table'
  id: string
  name: string
  /** Where in it: a step label, a field key, "config". */
  where: string
  /** The removed keys it uses. */
  uses: string[]
}

const PAGE = 200
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Keys of `keys` that appear as `{{<scope>.<key>…}}` in `value` (any scope in `scopes`). */
function referencedKeys(value: unknown, scopes: string[], keys: string[]): string[] {
  const text = JSON.stringify(value ?? null)
  return keys.filter((k) => scopes.some((s) => new RegExp(`\\{\\{[^}]*\\b${esc(s)}\\.${esc(k)}\\b`).test(text)))
}

/** Who uses `keys` (column keys) of data table `tableId`. */
export async function tableColumnDependents(db: any, tenantId: string, tableId: string, keys: string[]): Promise<Dependent[]> {
  if (!keys.length) return []
  const out: Dependent[] = []
  const [workflows, forms, reports, tables] = await Promise.all([
    keysetAll<any>(() => db.from('workflows').select('id, name, nodes, trigger_type, trigger_config').eq('tenant_id', tenantId), PAGE).catch(() => []),
    keysetAll<any>(() => db.from('forms').select('id, name, fields').eq('tenant_id', tenantId), PAGE).catch(() => []),
    keysetAll<any>(() => db.from('reports').select('id, name, config').eq('tenant_id', tenantId), PAGE).catch(() => []),
    keysetAll<any>(() => db.from('custom_tables').select('id, name, columns').eq('tenant_id', tenantId), PAGE).catch(() => []),
  ])
  for (const wf of workflows) {
    const nodes: any[] = Array.isArray(wf.nodes) ? wf.nodes : []
    const rowTrigger = wf.trigger_type === 'data_table_event' && String(wf.trigger_config?.table_id ?? '') === tableId
    for (const n of nodes) {
      const c = n?.config ?? {}
      const used = new Set<string>()
      if (dataTableIdOf(c) === tableId) {
        for (const k of Object.keys(c.column_values ?? {})) if (keys.includes(k)) used.add(k)
        for (const v of Object.values<any>(c.field_mappings ?? {})) if (keys.includes(String(v))) used.add(String(v))
        if (keys.includes(String(c.match_column ?? ''))) used.add(String(c.match_column))
        for (const f of Array.isArray(c.filters) ? c.filters : []) if (keys.includes(String(f?.column ?? ''))) used.add(String(f.column))
        // A step that reads the row: later steps' {{<row var>.<key>}}.
        const rowVar = String(c.output_row_var || 'row')
        for (const k of referencedKeys(nodes, [rowVar, `${rowVar}.data`], keys)) used.add(k)
      }
      if (rowTrigger) for (const k of referencedKeys(c, ['data_row', 'row', 'previous_row'], keys)) used.add(k)
      if (used.size) out.push({ kind: 'workflow', id: String(wf.id), name: String(wf.name), where: String(n.label ?? n.id), uses: [...used] })
    }
  }
  for (const form of forms) {
    for (const u of formTableUses(form.fields)) {
      if (u.tableId !== tableId) continue
      const used = u.columns.filter((c) => keys.includes(c))
      if (used.length) out.push({ kind: 'form', id: String(form.id), name: String(form.name), where: `field "${u.field}" (${u.what})`, uses: used })
    }
  }
  const source = `custom_table_${tableId}`
  for (const r of reports) {
    const cfg = typeof r.config === 'string' ? (() => { try { return JSON.parse(r.config) } catch { return null } })() : r.config
    if (!cfg || String(cfg.data_source ?? cfg.source ?? '') !== source) continue
    const text = JSON.stringify(cfg)
    const used = keys.filter((k) => text.includes(`"data_${k}"`) || text.includes(`"${k}"`))
    if (used.length) out.push({ kind: 'report', id: String(r.id), name: String(r.name), where: 'columns / charts', uses: used })
  }
  for (const t of tables) {
    for (const col of Array.isArray(t.columns) ? t.columns : []) {
      if (col?.type === 'lookup' && String(col.lookup?.sourceTableId ?? '') === tableId && keys.includes(String(col.lookup?.sourceColumn ?? ''))) {
        out.push({ kind: 'data_table', id: String(t.id), name: String(t.name), where: `lookup column "${col.name ?? col.key}"`, uses: [String(col.lookup.sourceColumn)] })
      }
    }
  }
  return out
}

/** Who reads `keys` (field keys) of form `formId`: workflows whose trigger or User Task links it. */
export async function formFieldDependents(db: any, tenantId: string, formId: string, keys: string[]): Promise<Dependent[]> {
  if (!keys.length) return []
  const out: Dependent[] = []
  const workflows = await keysetAll<any>(() => db.from('workflows').select('id, name, nodes').eq('tenant_id', tenantId), PAGE).catch(() => [])
  for (const wf of workflows) {
    const nodes: any[] = Array.isArray(wf.nodes) ? wf.nodes : []
    const linking = nodes.filter((n) => String(n?.config?.form_id ?? '') === formId)
    if (!linking.length) continue
    const asTrigger = linking.some((n) => n?.type === 'form_submitted')
    const tasks = linking.filter((n) => n?.type === 'user_task')
    const scopes = [...(asTrigger ? ['form', 'submission.values'] : []), ...(tasks.length ? ['task_data', ...tasks.map((t) => `${String(t.label ?? t.id).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30)}_task_data`)] : [])]
    for (const n of nodes) {
      const used = new Set(referencedKeys(n?.config ?? {}, scopes, keys))
      if (tasks.includes(n)) for (const k of Object.keys(n?.config?.field_values ?? {})) if (keys.includes(k)) used.add(k)
      if (used.size) out.push({ kind: 'workflow', id: String(wf.id), name: String(wf.name), where: String(n.label ?? n.id), uses: [...used] })
    }
  }
  return out
}

/**
 * Security trimming (object grants): reports and data tables the viewer may
 * not see are left out — neither their names nor their ids — and counted.
 */
export async function trimDependents(ctx: ServiceContext, deps: Dependent[]): Promise<{ dependents: Dependent[]; restricted: number }> {
  if (!deps.some((d) => d.kind === 'report' || d.kind === 'data_table')) return { dependents: deps, restricted: 0 }
  const [tables, reports] = await Promise.all([deniedObjectIds(ctx, 'data_table', 'view'), deniedObjectIds(ctx, 'report', 'view')])
  if (!tables.size && !reports.size) return { dependents: deps, restricted: 0 }
  const hidden = (d: Dependent) => (d.kind === 'data_table' && tables.has(String(d.id))) || (d.kind === 'report' && reports.has(String(d.id)))
  const restricted = new Set(deps.filter(hidden).map((d) => `${d.kind}:${d.id}`)).size
  return { dependents: deps.filter((d) => !hidden(d)), restricted }
}

/** "1 restricted item" / "3 restricted items". */
export function restrictedItemsLabel(count: number): string {
  return `${count} restricted item${count === 1 ? '' : 's'}`
}

/** One line per dependent ("workflow “Expense approval” (step “Record claim”) uses amount, status"); `restricted`: trimmed ones, counted only. */
export function describeDependents(deps: Dependent[], max = 8, restricted = 0): string[] {
  const noun: Record<Dependent['kind'], string> = { workflow: 'workflow', form: 'form', report: 'report', data_table: 'data table' }
  const lines = deps.map((d) => `${noun[d.kind]} “${d.name}” (${d.where}) uses ${d.uses.join(', ')}`)
  const out = lines.length > max ? [...lines.slice(0, max), `…and ${lines.length - max} more`] : lines
  return restricted > 0 ? [...out, `${restrictedItemsLabel(restricted)} you don't have access to`] : out
}
