/**
 * Reference integrity of a form (the form side of lib/workflow-integrity.ts):
 * lookups, choice option sources, Data table fields and dynamic properties
 * that read a data table must name a table of this workspace, and the
 * columns they use must be columns of it. Unresolved build references
 * ("{{ref:…}}", only filled in inside build_plan) and example placeholders
 * ("<table id>") in an id are refused.
 *
 *  - A NEW target (not in the previous version) on a missing table: an error
 *    (the field could never load). An unchanged one: a warning (the table was
 *    deleted since; the author is told, the edit still saves).
 *  - Columns a table lacks: warnings (the field shows blanks).
 * Read with the caller's tenant-filtered client; pure apart from that read.
 */

import { normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { customControlRefs } from '@/lib/forms/custom-controls/field'
import { formTargetErrors } from '@/lib/forms/custom-controls/manifest'
import { referencedColumns, DATA_TABLE_ROW_ID } from '@/lib/forms/data-table'
import { LOOKUP_ROW_ID } from '@/lib/forms/lookup'
import { layoutFormRules } from '@/lib/forms/form-rules'
import { allActions } from '@/lib/forms/field-buttons'

/* eslint-disable @typescript-eslint/no-explicit-any -- form JSON */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface TableUse { field: string; what: string; tableId: string; columns: string[] }

/** The data tables a form's fields read, with the columns each use names. */
export function formTableUses(rawFields: unknown): TableUse[] {
  const out: TableUse[] = []
  for (const f of normalizeTaskFields(Array.isArray(rawFields) ? rawFields : []) as TaskFieldDef[]) {
    if (f.type === 'lookup' && f.lookup && (f.lookup.source ?? 'table') === 'table' && f.lookup.table_id) {
      const l: any = f.lookup
      out.push({ field: f.key, what: 'lookup', tableId: String(l.table_id), columns: [...(l.search_columns ?? []), ...(l.display_columns ?? []), ...(l.value_column ? [l.value_column] : []), ...(l.fill ?? []).map((x: any) => x?.from), ...(l.filters ?? []).map((x: any) => x?.column)].filter(Boolean).map(String).filter((c) => c !== LOOKUP_ROW_ID) })
    }
    if (f.type === 'data_table' && f.data_table?.source === 'table' && f.data_table.table_id) {
      out.push({ field: f.key, what: 'Data table field', tableId: String(f.data_table.table_id), columns: referencedColumns(f.data_table).filter((c) => c !== DATA_TABLE_ROW_ID) })
    }
    if (f.options_source?.table_id) out.push({ field: f.key, what: 'options source', tableId: String(f.options_source.table_id), columns: f.options_source.column ? [String(f.options_source.column)] : [] })
    for (const [prop, binding] of Object.entries<any>(f.dynamic ?? {})) {
      if (binding?.kind === 'table' && binding.table_id) out.push({ field: f.key, what: `dynamic ${prop}`, tableId: String(binding.table_id), columns: [binding.value, binding.label].filter(Boolean).map(String) })
    }
  }
  return out
}

/** "{{ref:…}}" / "<… id>" left in an id anywhere in the fields or the rules. */
export function formPlaceholders(rawFields: unknown, layout: unknown): string[] {
  const out: string[] = []
  const scan = (value: unknown, path: string) => {
    if (typeof value === 'string') {
      if (/\{\{\s*ref:[^}]*\}\}/.test(value)) out.push(`${path} is "${value}": {{ref:…}} is only filled in inside build_plan — use the real id`)
      else if (/(_id|^id)$/i.test(path.split('.').pop() ?? '') && /^<[^>]+>$/.test(value.trim())) out.push(`${path} is the placeholder "${value}" — put the real id there`)
    } else if (Array.isArray(value)) value.forEach((v, i) => scan(v, `${path}[${i}]`))
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) scan(v, path ? `${path}.${k}` : k)
  }
  for (const f of Array.isArray(rawFields) ? rawFields as any[] : []) {
    const key = String(f?.key ?? '?')
    for (const k of ['lookup', 'data_table', 'options_source', 'dynamic']) if (f?.[k]) scan(f[k], `field "${key}" ${k}`)
  }
  for (const rule of layoutFormRules(layout)) for (const a of allActions(rule.then)) {
    for (const k of ['table_id', 'workflow_id', 'reference_id']) if ((a as any)[k] !== undefined) scan((a as any)[k], `rule "${rule.name ?? rule.id}" ${k}`)
  }
  return out
}

/**
 * Custom controls whose manifest is an app widget only (explicit targets without
 * "form") can't be placed on a form — on every write path (designer, REST,
 * MCP, config-as-code / package import, drafts), as all go through
 * formReferenceProblems. Forms saved before this check still load: the
 * field shows the control's "not available" note.
 */
export async function customControlTargetProblems(db: any, tenantId: string, fields: unknown): Promise<string[]> {
  const refs = customControlRefs(fields)
  if (!refs.length) return []
  const { controlLibraryForTags } = await import('./form-controls')
  return formTargetErrors(refs, await controlLibraryForTags(db, tenantId, refs.map((r) => r.tag)))
}

/**
 * Errors (thrown by the caller) and warnings for a form's data references.
 * `previous`: the fields before this save (unchanged targets on a missing
 * table are warnings, not errors).
 */
export async function formReferenceProblems(db: any, tenantId: string, stored: { fields: unknown; layout?: unknown }, previous: { fields: unknown } | null): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = [...formPlaceholders(stored.fields, stored.layout), ...await customControlTargetProblems(db, tenantId, stored.fields)]
  const warnings: string[] = []
  const uses = formTableUses(stored.fields)
  const before = new Set(formTableUses(previous?.fields).map((u) => `${u.field}|${u.tableId}`))
  for (const u of uses) {
    if (/\{\{|^</.test(u.tableId)) continue // reported as a placeholder above
    if (!UUID.test(u.tableId)) errors.push(`field "${u.field}": the ${u.what}'s table "${u.tableId}" is not an id — look the table up (data_tables_list) and use its id`)
  }
  const ids = [...new Set(uses.map((u) => u.tableId).filter((id) => UUID.test(id)))]
  if (!ids.length) return { errors, warnings }
  let tables: Map<string, { name: string; columns: Set<string> }>
  try {
    const { data, error } = await db.from('custom_tables').select('id, name, columns').eq('tenant_id', tenantId).in('id', ids)
    if (error || !Array.isArray(data)) return { errors, warnings }
    tables = new Map(data.map((t: any) => [String(t.id), { name: String(t.name ?? t.id), columns: new Set((Array.isArray(t.columns) ? t.columns : []).map((c: any) => String(c?.key ?? ''))) }]))
  } catch {
    return { errors, warnings }
  }
  for (const u of uses) {
    if (!UUID.test(u.tableId)) continue
    const table = tables.get(u.tableId)
    if (!table) {
      const line = `field "${u.field}": the ${u.what} reads data table ${u.tableId}, which is not in this workspace`
      if (before.has(`${u.field}|${u.tableId}`)) warnings.push(`${line} (it was deleted?) — the field stays empty`)
      else errors.push(line)
      continue
    }
    const missing = [...new Set(u.columns.filter((c) => c && !table.columns.has(c) && !['id', 'created_at', 'updated_at', 'date_created'].includes(c)))]
    if (missing.length) warnings.push(`field "${u.field}": "${table.name}" has no column ${missing.map((c) => `"${c}"`).join(', ')} (the ${u.what} shows blanks) — columns: ${[...table.columns].slice(0, 12).join(', ')}`)
  }
  return { errors, warnings }
}
