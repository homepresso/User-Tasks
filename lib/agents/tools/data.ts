/**
 * Data-table tools of an agent (server only): query_data_table,
 * insert_data_row, insert_data_rows (many, same insert grant), update_data_rows, delete_data_rows.
 *
 * Access is per table and per operation (output_config.data_access.grants:
 * read / insert / update / delete). New agents have none; a legacy
 * "all tables" agent may read / insert / update any table (never delete).
 * With an acting person, reads need data.view and writes data.manage_rows;
 * without one the agent's grants apply. Updates and deletes are capped per
 * call.
 *
 * Object grants on the table (lib/services/object-access) apply on top: a
 * restricted table is used only when the person whose access counts holds a
 * grant (View to read, Edit to change rows) or Manage roles. That person is
 * the acting person when the run has one; otherwise the agent acts as itself
 * and its creator (agents.created_by, who configured its table access)
 * vouches. Nobody vouching → a restricted table is "not found".
 */
import { agentTableAllows, type AgentTableOperation } from '@/lib/agent-knowledge'
import { ceilingAllowsTable } from '@/lib/agents/ceiling'
import { AgentToolError, requireActingPermission, type AgentToolRuntime, type ToolResult } from './runtime'
import { mergeRowData, RowMergeConflictError } from '@/lib/data-table-row-merge'
import { userMayAccess } from '@/lib/services/object-access'
import { cellWarningsOutput, prepareNewRows } from '@/lib/data-table-new-rows'

const COLUMN = /^[A-Za-z0-9_ -]{1,64}$/
export const MAX_UPDATE_ROWS = 100
export const MAX_INSERT_ROWS = 100

const OPERATION: Record<string, AgentTableOperation> = {
  query_data_table: 'read', insert_data_row: 'insert', insert_data_rows: 'insert', update_data_rows: 'update', delete_data_rows: 'delete',
}
const OPERATION_LABEL: Record<AgentTableOperation, string> = { read: 'read', insert: 'add rows to', update: 'update rows in', delete: 'delete rows from' }

export function dataToolsEnabled(runtime: AgentToolRuntime): boolean {
  const access = runtime.outputConfig.data_access
  return access.mode === 'all' || (access.mode === 'selected' && access.grants.length > 0)
}

async function resolveTable(runtime: AgentToolRuntime, tableName: unknown, op: AgentTableOperation) {
  const name = String(tableName ?? '').trim()
  if (!name) throw new AgentToolError('table_name is required')
  const db = runtime.db() as any
  const { data: table } = await db.from('custom_tables').select('id, name, columns').eq('name', name).eq('tenant_id', runtime.tenantId).maybeSingle()
  if (!table) throw new AgentToolError(`Table "${name}" not found`, 404)
  // A table-scoped credential: other tables don't exist for this run.
  if (!ceilingAllowsTable(runtime.ceiling, String(table.id))) throw new AgentToolError(`Table "${name}" not found`, 404)
  if (!agentTableAllows(runtime.outputConfig.data_access, table.id, op)) {
    throw new AgentToolError(`This agent may not ${OPERATION_LABEL[op]} table "${table.name}" — grant it on the agent's Tools tab`, 403)
  }
  await requireAgentTableGrant(runtime, table, op)
  return table as { id: string; name: string; columns?: unknown }
}

/** Object grants on the table, for the acting person or (no person) the agent's creator. See the header. */
export async function agentMayUseTable(runtime: AgentToolRuntime, tableId: string, op: AgentTableOperation): Promise<boolean> {
  if (!ceilingAllowsTable(runtime.ceiling, tableId)) return false
  const db = runtime.db() as any
  const capability = op === 'read' ? 'view' : 'edit'
  if (runtime.actingUserId) {
    const perms = await runtime.permissions()
    return (await userMayAccess(db, runtime.tenantId, runtime.actingUserId, 'data_table', tableId, capability, perms ? { permissions: new Set(perms) } : undefined)).ok
  }
  const { data: agent } = await db.from('agents').select('created_by').eq('id', runtime.agentId).eq('tenant_id', runtime.tenantId).maybeSingle()
  return (await userMayAccess(db, runtime.tenantId, agent?.created_by ?? null, 'data_table', tableId, capability)).ok
}

async function requireAgentTableGrant(runtime: AgentToolRuntime, table: { id: string; name: string }, op: AgentTableOperation) {
  if (await agentMayUseTable(runtime, table.id, op)) return
  if (op !== 'read' && (await agentMayUseTable(runtime, table.id, 'read'))) {
    throw new AgentToolError(`Table "${table.name}" is restricted: ${runtime.actingUserId ? 'you have' : "this agent's owner has"} no Edit grant on it`, 403)
  }
  throw new AgentToolError(`Table "${table.name}" not found`, 404)
}

function column(value: unknown, label: string): string {
  const col = String(value ?? '').trim()
  if (!COLUMN.test(col)) throw new AgentToolError(`${label} must be a column name (letters, numbers, spaces, - or _)`)
  return col
}

export async function runDataTool(runtime: AgentToolRuntime, name: string, args: Record<string, any>): Promise<ToolResult> {
  if (!dataToolsEnabled(runtime)) throw new AgentToolError('Data access is disabled for this agent', 403)
  const db = runtime.db() as any
  const op = OPERATION[name]
  if (!op) throw new AgentToolError(`Unknown data tool: ${name}`)
  const table = await resolveTable(runtime, args.table_name, op)

  if (name === 'query_data_table') {
    await requireActingPermission(runtime, ['data.view'], { requireUser: false, what: 'Reading data' })
    const limit = Math.max(1, Math.min(Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 50, 100))
    let q = db.from('custom_table_rows').select('id, data').eq('table_id', table.id).eq('tenant_id', runtime.tenantId).limit(limit)
    if (args.filter_column && args.filter_value !== undefined && args.filter_value !== null) {
      q = q.filter(`data->>${column(args.filter_column, 'filter_column')}`, 'eq', String(args.filter_value))
    }
    const { data: rows, error } = await q
    if (error) throw new AgentToolError(error.message, 500)
    return { table: table.name, rows: (rows ?? []).map((r: any) => ({ id: r.id, ...r.data })), count: rows?.length ?? 0 }
  }

  if (name === 'insert_data_row') {
    await requireActingPermission(runtime, ['data.manage_rows'], { requireUser: false, what: 'Adding rows' })
    const data = args.data && typeof args.data === 'object' && !Array.isArray(args.data) ? args.data : null
    if (!data) throw new AgentToolError('data must be a JSON object of column values')
    // Typed by column, ID and Date Created filled in — as the data table service and workflow steps write rows.
    const prepared = await prepareNewRows(db, { id: table.id, columns: table.columns }, runtime.tenantId, [data])
    const { data: row, error } = await db.from('custom_table_rows').insert({ table_id: table.id, tenant_id: runtime.tenantId, data: prepared.rows[0] }).select('id').maybeSingle()
    if (error) throw new AgentToolError(error.message, 500)
    return { success: true, table: table.name, row_id: row?.id ?? null, ...(prepared.warnings.length ? { cell_warnings: cellWarningsOutput(prepared.warnings, false) } : {}) }
  }

  if (name === 'insert_data_rows') {
    await requireActingPermission(runtime, ['data.manage_rows'], { requireUser: false, what: 'Adding rows' })
    const rows = Array.isArray(args.rows) ? args.rows : null
    if (!rows || !rows.length) throw new AgentToolError('rows must be a non-empty array of JSON objects of column values')
    if (rows.length > MAX_INSERT_ROWS) throw new AgentToolError(`At most ${MAX_INSERT_ROWS} rows per call`)
    if (rows.some((r: unknown) => !r || typeof r !== 'object' || Array.isArray(r))) throw new AgentToolError('Each row must be a JSON object of column values')
    const prepared = await prepareNewRows(db, { id: table.id, columns: table.columns }, runtime.tenantId, rows)
    const { data: inserted, error } = await db.from('custom_table_rows').insert(prepared.rows.map((data) => ({ table_id: table.id, tenant_id: runtime.tenantId, data }))).select('id')
    if (error) throw new AgentToolError(error.message, 500)
    return { success: true, table: table.name, inserted: inserted?.length ?? rows.length, row_ids: (inserted ?? []).map((r: any) => r.id), ...(prepared.warnings.length ? { cell_warnings: cellWarningsOutput(prepared.warnings, true) } : {}) }
  }

  if (name === 'update_data_rows') {
    await requireActingPermission(runtime, ['data.manage_rows'], { requireUser: false, what: 'Updating rows' })
    const filterColumn = column(args.filter_column, 'filter_column')
    if (args.filter_value === undefined || args.filter_value === null) throw new AgentToolError('filter_value is required')
    const updates = args.updates && typeof args.updates === 'object' && !Array.isArray(args.updates) ? args.updates : null
    if (!updates) throw new AgentToolError('updates must be a JSON object of column values')
    const { data: rows, error } = await db.from('custom_table_rows').select('id, data')
      .eq('table_id', table.id).eq('tenant_id', runtime.tenantId)
      .filter(`data->>${filterColumn}`, 'eq', String(args.filter_value))
      .limit(MAX_UPDATE_ROWS + 1)
    if (error) throw new AgentToolError(error.message, 500)
    if ((rows ?? []).length > MAX_UPDATE_ROWS) {
      throw new AgentToolError(`More than ${MAX_UPDATE_ROWS} rows match — narrow the filter (agents update at most ${MAX_UPDATE_ROWS} rows per call)`)
    }
    let updated = 0
    for (const row of rows ?? []) {
      // Conditional merge (lib/data-table-row-merge): a concurrent change to
      // another column of the row is kept, not overwritten from our read.
      try {
        const merged = await mergeRowData(db as any, { tenantId: runtime.tenantId, tableId: table.id, rowId: row.id }, (current) => ({ ...current, ...updates }))
        if (merged.found) updated++
      } catch (mergeError) {
        if (mergeError instanceof RowMergeConflictError) throw new AgentToolError(mergeError.message, 409)
        throw new AgentToolError(mergeError instanceof Error ? mergeError.message : 'Failed to update row', 500)
      }
    }
    return { success: true, table: table.name, updated }
  }

  if (name === 'delete_data_rows') {
    await requireActingPermission(runtime, ['data.manage_rows'], { requireUser: false, what: 'Deleting rows' })
    const filterColumn = column(args.filter_column, 'filter_column')
    if (args.filter_value === undefined || args.filter_value === null || String(args.filter_value) === '') throw new AgentToolError('filter_value is required')
    const { data: rows, error } = await db.from('custom_table_rows').select('id')
      .eq('table_id', table.id).eq('tenant_id', runtime.tenantId)
      .filter(`data->>${filterColumn}`, 'eq', String(args.filter_value))
      .limit(MAX_UPDATE_ROWS + 1)
    if (error) throw new AgentToolError(error.message, 500)
    if ((rows ?? []).length > MAX_UPDATE_ROWS) {
      throw new AgentToolError(`More than ${MAX_UPDATE_ROWS} rows match — narrow the filter (agents delete at most ${MAX_UPDATE_ROWS} rows per call)`)
    }
    const ids = (rows ?? []).map((r: any) => r.id)
    if (ids.length === 0) return { success: true, table: table.name, deleted: 0 }
    const { error: deleteError } = await db.from('custom_table_rows').delete().in('id', ids).eq('tenant_id', runtime.tenantId).eq('table_id', table.id)
    if (deleteError) throw new AgentToolError(deleteError.message, 500)
    return { success: true, table: table.name, deleted: ids.length }
  }

  throw new AgentToolError(`Unknown data tool: ${name}`)
}
