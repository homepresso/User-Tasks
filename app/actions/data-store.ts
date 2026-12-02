'use server'

import { normalizeTagList } from '@/lib/tags/normalize'
import { createClient, getCachedUser } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { requirePermission } from '@/lib/permissions-server'
import { enqueueDataTableEventWorkflows } from '@/lib/data-table-workflow-triggers'
import { enqueueDeletionJob, kickDeletionProcessor } from '@/lib/deletion-queue'
import { normalizeRowData, slugifyColumnName, type CellColumn } from '@/lib/data-table-cells'
import { mergeRowData, RowMergeConflictError } from '@/lib/data-table-row-merge'
import { recordAssetChange } from '@/lib/github-sync/enqueue'
import { findRecentDuplicate } from '@/lib/recent-duplicate'
import { reserveRowNumbers } from '@/lib/data-table-row-numbers'
import { requireUsableTableForUser, trimTablesForUser } from '@/lib/services/data-table-access'
import type { ObjectCapability } from '@/lib/services/object-access'
import { hasServiceDb } from '@/lib/providers/db'
import { createServiceClient } from '@/lib/cron-auth'

/**
 * Object grants on the table (lib/services/object-access): a restricted table
 * is "not found" outside its grants; rows and columns need an Edit grant,
 * deleting the table a Delete grant. Checked in the table's own workspace.
 */
async function requireTableGrant(supabase: any, userId: string, tableId: string, capability: ObjectCapability) {
  await requireUsableTableForUser(supabase, grantsDb(supabase), userId, tableId, capability)
}

/** Where grants are read: the service client when configured (any workspace), else the cookie client (RLS: the current one). */
function grantsDb(supabase: any) {
  return hasServiceDb() ? createServiceClient() : supabase
}

async function requireAuth() {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')
  return { supabase, user }
}

export async function createCustomTable(formData: FormData) {
  await requirePermission('data.create')
  const { supabase, user } = await requireAuth()

  const { data: profile } = await supabase.from('users').select('current_tenant_id, tenant_id').eq('id', user.id).single()
  const tenantId = profile?.current_tenant_id ?? profile?.tenant_id
  if (!tenantId) throw new Error('No tenant')

  const name = formData.get('name') as string
  const description = formData.get('description') as string
  const tags = parseFormTags(formData.get('tags'))
  const slug = tableSlug(name)

  // A repeated submit (double click, retry) must not add a second table.
  const recent = await findRecentDuplicate<{ id: string }>(supabase, 'custom_tables', { tenant_id: tenantId, created_by: user.id, name }, { select: 'id' })
  if (recent) {
    revalidatePath('/data')
    return { id: recent.id }
  }

  // Table names are unique per workspace (by slug): offer the next free name instead of failing.
  const taken = await existingTableSlugs(supabase, tenantId, slug)
  if (taken.has(slug)) {
    return { exists: true as const, name, suggestion: nextFreeTableName(name, taken) }
  }

  const { data: created, error } = await supabase.from('custom_tables').insert({
    tenant_id: tenantId,
    name,
    slug,
    description: description || null,
    columns: [
      { id: crypto.randomUUID(), name: 'ID', type: 'number', key: 'id' },
      { id: crypto.randomUUID(), name: 'Date Created', type: 'date', key: 'date_created' },
    ],
    ...(tags.length ? { tags } : {}),
    created_by: user.id,
  }).select('id').single()

  // A table this person can't see may still hold the name.
  if (error && (error as { code?: string }).code === '23505') {
    return { exists: true as const, name, suggestion: nextFreeTableName(name, new Set([...taken, slug])) }
  }
  if (error) throw error
  if ((created as any)?.id) {
    void recordAssetChange({ supabase, tenantId, assetType: 'data_table', assetId: (created as any).id, assetName: name, action: 'save', actorId: user.id })
  }
  revalidatePath('/data')
  return { id: (created as any)?.id as string | undefined }
}

/** Tags from the create dialog (a JSON array in the form data). */
function parseFormTags(value: FormDataEntryValue | null): string[] {
  if (typeof value !== 'string' || !value.trim()) return []
  try { return normalizeTagList(JSON.parse(value)) } catch { throw new Error('Tags must be at most 30 names of at most 60 characters') }
}

function tableSlug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

/** Slugs in the workspace that start with this one (the slug itself and "slug-2", "slug-3", …). */
async function existingTableSlugs(supabase: any, tenantId: string, slug: string): Promise<Set<string>> {
  const { data } = await supabase.from('custom_tables').select('slug').eq('tenant_id', tenantId).like('slug', `${slug.replace(/[\\%_]/g, (c: string) => `\\${c}`)}%`).limit(500)
  return new Set(((data ?? []) as { slug: string }[]).map((r) => r.slug))
}

/** "Clients" → "Clients 2" (or the next number whose slug is free). */
function nextFreeTableName(name: string, taken: Set<string>): string {
  const base = name.trim().replace(/\s+\d+$/, '')
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base} ${n}`
    if (!taken.has(tableSlug(candidate))) return candidate
  }
  return `${base} ${Date.now()}`
}

export async function updateTableColumns(tableId: string, columns: any[]) {
  await requirePermission('data.edit_schema')
  const { supabase, user } = await requireAuth()
  await requireTableGrant(supabase, user.id, tableId, 'edit')
  // Every column needs a stable `key` — it is the canonical row-data key used
  // by the grid, workflow engine, MCP tools, and agents. Backfill missing keys
  // from the name (once assigned, a key never changes even if the name does).
  const normalized = columns.map((col) => ({
    ...col,
    key: col.key || slugifyColumnName(String(col.name ?? '')),
  }))
  const { data: updated, error } = await supabase.from('custom_tables').update({ columns: normalized }).eq('id', tableId).select('tenant_id, name').single()
  if (error) throw error
  if ((updated as any)?.tenant_id) {
    void recordAssetChange({ supabase, tenantId: (updated as any).tenant_id, assetType: 'data_table', assetId: tableId, assetName: (updated as any).name ?? null, action: 'save' })
  }
  revalidatePath('/data')
}

export async function deleteCustomTable(tableId: string) {
  await requirePermission('data.delete')
  const { supabase, user } = await requireAuth()
  await requireTableGrant(supabase, user.id, tableId, 'delete')
  const { data: table, error } = await supabase.from('custom_tables').select('id, name, tenant_id').eq('id', tableId).single()
  if (error) throw error
  if (!table) throw new Error('Table not found')
  await enqueueDeletionJob(supabase, {
    tenantId: (table as any).tenant_id,
    createdBy: user.id,
    targetType: 'data_table',
    targetId: tableId,
    payload: { name: (table as any).name ?? null },
  })
  void recordAssetChange({ supabase, tenantId: (table as any).tenant_id, assetType: 'data_table', assetId: tableId, assetName: (table as any).name ?? null, action: 'delete', actorId: user.id })
  kickDeletionProcessor()
  revalidatePath('/data')
}

export async function bulkDeleteCustomTables(tableIds: string[]) {
  await requirePermission('data.delete')
  const { supabase, user } = await requireAuth()

  const uniqueIds = Array.from(new Set(tableIds.map((id) => id.trim()).filter(Boolean)))
  if (uniqueIds.length === 0) return { queued: 0 }

  const { data: tables, error } = await supabase
    .from('custom_tables')
    .select('id, name, tenant_id')
    .in('id', uniqueIds)

  if (error) throw error
  // Restricted tables without a Delete grant are skipped (as if not found).
  const deletable = await trimTablesForUser(grantsDb(supabase), user.id, (tables ?? []) as any[], 'delete')

  for (const table of deletable) {
    await enqueueDeletionJob(supabase, {
      tenantId: (table as any).tenant_id,
      createdBy: user.id,
      targetType: 'data_table',
      targetId: (table as any).id,
      payload: { name: (table as any).name ?? null },
    })
    void recordAssetChange({ supabase, tenantId: (table as any).tenant_id, assetType: 'data_table', assetId: (table as any).id, assetName: (table as any).name ?? null, action: 'delete', actorId: user.id })
  }

  kickDeletionProcessor()
  revalidatePath('/data')
  return { queued: deletable.length }
}

export async function insertRow(tableId: string, _clientTenantId: string, data: Record<string, any>) {
  await requirePermission('data.manage_rows')
  const { supabase, user } = await requireAuth()
  await requireTableGrant(supabase, user.id, tableId, 'edit')

  // The row belongs to the table's workspace — never a tenant id the client
  // sent (the parameter stays for the existing callers and is ignored). The
  // table read goes through RLS, so it must be visible to the caller.
  const { data: table } = await supabase.from('custom_tables').select('columns, tenant_id').eq('id', tableId).single()
  if (!table) throw new Error('Table not found')
  const effectiveTenantId = String((table as any).tenant_id)

  // Auto-populate system columns
  const cols = (table?.columns ?? []) as any[]

  // Auto-number ID
  if (!data.id && data.id !== 0) {
    const idCol = cols.find((c: any) => c.key === 'id' && c.type === 'number')
    if (idCol) data.id = await reserveRowNumbers(supabase, tableId, effectiveTenantId)
  }

  // Auto date created
  if (!data.date_created && !data['Date Created']) {
    const dateCol = cols.find((c: any) => c.key === 'date_created')
    if (dateCol) data['Date Created'] = new Date().toISOString().split('T')[0]
  }

  const { data: insertedRow, error } = await supabase.from('custom_table_rows').insert({
    table_id: tableId,
    tenant_id: effectiveTenantId,
    data,
    created_by: user.id,
    updated_by: user.id, // On insert, creator is also the most recent editor
  } as any).select('id').single()
  if (error) throw new Error(`Insert row failed: ${error.message} (tenant: ${effectiveTenantId}, table: ${tableId})`)
  if (insertedRow?.id) {
    await enqueueDataTableEventWorkflows({
      supabase,
      tenantId: effectiveTenantId,
      tableId,
      rowId: insertedRow.id,
      rowData: data,
      eventType: 'created',
      initiator: { userId: user.id, via: 'ui' },
    })
  }
  return insertedRow?.id as string | undefined
}

/**
 * Change cells of one row. `changes` holds the cells to change only: the
 * row's other cells are kept as they are when the write lands, so two people
 * editing different cells of the same row at once both keep their change
 * (lib/data-table-row-merge; it used to write the caller's whole copy of the
 * row back, undoing a concurrent edit of another cell). Legacy name-keyed
 * cells converge onto canonical column keys, as the grid and the row API do.
 */
export async function updateRow(rowId: string, changes: Record<string, any>) {
  await requirePermission('data.manage_rows')
  const { supabase, user } = await requireAuth()
  const { data: existingRow } = await supabase
    .from('custom_table_rows')
    .select('id, table_id, tenant_id')
    .eq('id', rowId)
    .maybeSingle()
  if (!existingRow?.table_id || !existingRow?.tenant_id) throw new Error('Row not found')
  await requireTableGrant(supabase, user.id, String(existingRow.table_id), 'edit')
  const { data: table } = await supabase.from('custom_tables').select('columns').eq('id', existingRow.table_id).maybeSingle()
  const columns: CellColumn[] = (Array.isArray(table?.columns) ? table.columns : [])
    .filter((col: any) => col && (col.key || col.name))
    .map((col: any) => ({ key: col.key, name: String(col.name ?? col.key) }))

  // Stamp updated_by so the detail drawer can show "Last edited by X", and
  // updated_at explicitly (UPDATEs don't re-fire the column default).
  let merged
  try {
    merged = await mergeRowData(
      supabase as any,
      { tenantId: existingRow.tenant_id, tableId: existingRow.table_id, rowId },
      (current) => ({ ...normalizeRowData(current, columns), ...(changes ?? {}) }),
      { extra: { updated_by: user.id, updated_at: new Date().toISOString() } },
    )
  } catch (error) {
    if (error instanceof RowMergeConflictError) throw new Error(error.message)
    throw error
  }
  if (!merged.found) throw new Error('Row not found')
  await enqueueDataTableEventWorkflows({
    supabase,
    tenantId: existingRow.tenant_id,
    tableId: existingRow.table_id,
    rowId,
    rowData: merged.data,
    eventType: 'updated',
    initiator: { userId: user.id, via: 'ui' },
  })
}

export async function deleteRow(rowId: string) {
  await requirePermission('data.manage_rows')
  const { supabase, user } = await requireAuth()

  const { data: row } = await supabase.from('custom_table_rows').select('table_id, tenant_id, data').eq('id', rowId).single()
  if (!row) throw new Error('Row not found')
  await requireTableGrant(supabase, user.id, String(row.table_id), 'edit')

  await enqueueDeletionJob(supabase, {
    tenantId: row.tenant_id,
    createdBy: user.id,
    targetType: 'data_row',
    targetId: rowId,
    payload: {
      table_id: row.table_id,
      row_data: (row.data as Record<string, any>) ?? {},
    },
  })
  kickDeletionProcessor()
}

export async function bulkDeleteRows(rowIds: string[]) {
  await requirePermission('data.manage_rows')
  const { supabase, user } = await requireAuth()

  const uniqueIds = Array.from(new Set(rowIds.map((id) => id.trim()).filter(Boolean)))
  if (uniqueIds.length === 0) return { queued: 0 }

  const { data: rows, error } = await supabase
    .from('custom_table_rows')
    .select('id, table_id, tenant_id, data')
    .in('id', uniqueIds)

  if (error) throw error
  // Rows of restricted tables without an Edit grant are skipped.
  const tableRefs = [...new Map(((rows ?? []) as any[]).map((r) => [`${r.tenant_id}:${r.table_id}`, { id: String(r.table_id), tenant_id: r.tenant_id }])).values()]
  const editable = new Set((await trimTablesForUser(grantsDb(supabase), user.id, tableRefs, 'edit')).map((t) => `${t.tenant_id}:${t.id}`))
  const deletable = ((rows ?? []) as any[]).filter((r) => editable.has(`${r.tenant_id}:${r.table_id}`))

  for (const row of deletable) {
    await enqueueDeletionJob(supabase, {
      tenantId: (row as any).tenant_id,
      createdBy: user.id,
      targetType: 'data_row',
      targetId: (row as any).id,
      payload: {
        table_id: (row as any).table_id,
        row_data: ((row as any).data as Record<string, any>) ?? {},
      },
    })
  }

  kickDeletionProcessor()
  return { queued: deletable.length }
}
