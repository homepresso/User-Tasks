/**
 * Move confidential workspace files out of the public task-files bucket
 * (pen test 2026-12-09, F-1 follow-up). Server only; run by
 * scripts/copy-confidential-task-files.ts, never by the app.
 *
 *  1. copy: every object under data-tables/, agent-knowledge/ and
 *     workflow-files/ in task-files is copied to task-files-private under the
 *     same key (skipped when the private copy exists). With `deleteSource`,
 *     the public copy is removed once the private one is there with the same
 *     size — only then are the old public URLs dead.
 *  2. backfill: stored links to those objects (data-table cells and their
 *     change history, agent knowledge lists, workflow and agent run values,
 *     task metadata) are rewritten to the private object: the authorised
 *     /files/task-files-private/<key> URL (Supabase storage) or a
 *     `storage://task-files-private/<key>` reference (other providers).
 *
 * Both steps are idempotent: a second run finds nothing to do. Reads already
 * resolve old links to the authorised route (lib/storage/refs.ts) and the
 * route falls back to the legacy copy, so the steps can run in any order.
 */

import type { StorageProvider } from '@/lib/providers/storage/types'
import { CONFIDENTIAL_FILES_BUCKET, CONFIDENTIAL_KEY_PREFIXES, LEGACY_TASK_FILES_BUCKET, canonicalStorageObject } from './buckets'
import { formatStorageRef, parseOwnStorageUrl, storageObjectUrl } from './refs'
import type { PublicConfig } from '@/lib/config/public'

export interface CopyReport {
  scanned: number
  copied: number
  alreadyPrivate: number
  deletedSource: number
  failed: Array<{ key: string; error: string }>
}

export interface CopyOptions {
  dryRun?: boolean
  /** Remove the public copy once the private one exists with the same size. */
  deleteSource?: boolean
  log?: (line: string) => void
  pageSize?: number
}

export async function copyConfidentialObjects(storage: StorageProvider, options: CopyOptions = {}): Promise<CopyReport> {
  const report: CopyReport = { scanned: 0, copied: 0, alreadyPrivate: 0, deletedSource: 0, failed: [] }
  const log = options.log ?? (() => {})
  if (!options.dryRun) await storage.ensureBucket(CONFIDENTIAL_FILES_BUCKET, { public: false })
  for (const prefix of CONFIDENTIAL_KEY_PREFIXES) {
    let cursor: string | null = null
    do {
      const page = await storage.list(LEGACY_TASK_FILES_BUCKET, prefix, { limit: options.pageSize ?? 1000, cursor })
      cursor = page.cursor
      for (const object of page.objects) {
        if (!object.key.startsWith(prefix)) continue
        report.scanned++
        try {
          const existing = await storage.head(CONFIDENTIAL_FILES_BUCKET, object.key)
          if (existing) report.alreadyPrivate++
          else if (options.dryRun) { report.copied++; log(`would copy ${object.key}`) }
          else {
            await storage.copy(LEGACY_TASK_FILES_BUCKET, object.key, object.key, { toBucket: CONFIDENTIAL_FILES_BUCKET, upsert: false })
            report.copied++
            log(`copied ${object.key}`)
          }
          if (options.deleteSource) {
            const copy = options.dryRun ? existing : await storage.head(CONFIDENTIAL_FILES_BUCKET, object.key)
            if (copy && copy.size === object.size) {
              if (!options.dryRun) await storage.delete(LEGACY_TASK_FILES_BUCKET, [object.key])
              report.deletedSource++
              log(`${options.dryRun ? 'would delete' : 'deleted'} public copy ${object.key}`)
            }
          }
        } catch (error) {
          report.failed.push({ key: object.key, error: (error as Error).message })
        }
      }
    } while (cursor)
  }
  return report
}

/**
 * The value with every stored link to a confidential workspace file
 * rewritten to the private object (`refs`: storage references, else the
 * absolute authorised URL), at any depth of JSON. `changed` is false when
 * nothing needed rewriting.
 */
export function rewriteConfidentialLinks<T>(value: T, options: { refs: boolean; config?: PublicConfig }): { value: T; changed: boolean } {
  let changed = false
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (!v.includes('task-files')) return v
      const ref = parseOwnStorageUrl(v, options.config)
      if (!ref) return v
      const target = canonicalStorageObject(ref.bucket, ref.key)
      if (target.bucket !== CONFIDENTIAL_FILES_BUCKET) return v
      const next = options.refs
        ? `${formatStorageRef(target.bucket, target.key)}${ref.search}`
        : `${storageObjectUrl(target.bucket, target.key, { absolute: true, config: options.config })}${ref.search}`
      if (next !== v) changed = true
      return next
    }
    if (Array.isArray(v)) return v.map(visit)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) out[k] = visit(inner)
      return out
    }
    return v
  }
  const next = visit(value) as T
  return { value: changed ? next : value, changed }
}

/** Tables and JSON columns that can hold links to confidential files. */
export const CONFIDENTIAL_LINK_COLUMNS: ReadonlyArray<{ table: string; columns: string[] }> = [
  { table: 'custom_table_rows', columns: ['data'] },
  { table: 'custom_table_row_changes', columns: ['old_value', 'new_value'] },
  { table: 'agents', columns: ['output_config'] },
  { table: 'workflow_runs', columns: ['variables', 'node_results', 'pause_variables'] },
  { table: 'agent_runs', columns: ['files', 'outputs'] },
  { table: 'tasks', columns: ['metadata'] },
]

export interface BackfillReport {
  table: string
  scanned: number
  rewritten: number
  failed: number
}

/**
 * Rewrite stored links table by table (keyset by id, `pageSize` rows a
 * page). `db` is a service-role supabase-style client.
 */
export async function backfillConfidentialLinks(
  db: any, // eslint-disable-line @typescript-eslint/no-explicit-any -- supabase-style service client
  options: { refs: boolean; dryRun?: boolean; pageSize?: number; log?: (line: string) => void; config?: PublicConfig },
): Promise<BackfillReport[]> {
  const reports: BackfillReport[] = []
  const log = options.log ?? (() => {})
  for (const { table, columns } of CONFIDENTIAL_LINK_COLUMNS) {
    const report: BackfillReport = { table, scanned: 0, rewritten: 0, failed: 0 }
    let after: string | null = null
    for (;;) {
      let query = db.from(table).select(['id', ...columns].join(', ')).order('id', { ascending: true }).limit(options.pageSize ?? 500)
      if (after) query = query.gt('id', after)
      const { data, error } = await query
      if (error) {
        // A table this install doesn't have (older schema): nothing to rewrite there.
        log(`${table}: skipped (${error.message})`)
        break
      }
      const rows = (data ?? []) as Array<Record<string, unknown>>
      if (!rows.length) break
      for (const row of rows) {
        report.scanned++
        const patch: Record<string, unknown> = {}
        for (const column of columns) {
          const { value, changed } = rewriteConfidentialLinks(row[column], { refs: options.refs, config: options.config })
          if (changed) patch[column] = value
        }
        if (!Object.keys(patch).length) continue
        report.rewritten++
        if (options.dryRun) { log(`${table} ${row.id}: would rewrite ${Object.keys(patch).join(', ')}`); continue }
        const { error: updateError } = await db.from(table).update(patch).eq('id', row.id)
        if (updateError) { report.failed++; log(`${table} ${row.id}: ${updateError.message}`) }
      }
      after = String(rows[rows.length - 1].id)
      if (rows.length < (options.pageSize ?? 500)) break
    }
    reports.push(report)
  }
  return reports
}
