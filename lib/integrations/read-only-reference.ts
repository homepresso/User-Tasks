/* eslint-disable @typescript-eslint/no-explicit-any -- stored request_config is untyped JSON */
/**
 * The read-only rule for integration references.
 *
 * Callers that only read (reports and report previews, REST / OData report
 * feeds, form lookups, Data table sources, Live Reference bindings, app
 * cards, the browser's reference runner) pass `readOnly: true` to
 * lib/reference-executor. The executor then refuses anything that could
 * change an external system, for EVERY executor (generic HTTP, connector
 * executors for AWS / Azure / Google Cloud / GitHub, S3, Azure Blob, SFTP,
 * SQL and MongoDB databases, e-signature, table objects, custom references):
 *
 *   - a connector template whose risk is 'read' may run; one whose risk is
 *     'write' or 'destructive' never runs read-only (even a GET: Key Vault
 *     "Get Secret" is destructive);
 *   - otherwise only safe methods / operations run: HTTP GET, HEAD and
 *     OPTIONS; SFTP list / download / stat / exists; e-signature status,
 *     download and template search; table-object list / get; MongoDB find /
 *     findOne / aggregate (no $out / $merge) / countDocuments /
 *     listCollections; ONE SQL statement that starts as a read (SELECT /
 *     WITH / SHOW / VALUES / TABLE / DESCRIBE / EXPLAIN), names no write
 *     keyword and runs in a read-only transaction where the driver has one.
 *
 * Hand-built references are judged by what they send, not by a stored
 * `risk` value (only a connector template's declared risk is trusted).
 *
 * Pure and client-safe.
 */

export const READ_ONLY_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])
export const READ_ONLY_SFTP_OPERATIONS: ReadonlySet<string> = new Set(['list', 'download', 'stat', 'exists'])
export const READ_ONLY_ESIGN_OPERATIONS: ReadonlySet<string> = new Set(['get_status', 'download_signed', 'search_templates'])
export const READ_ONLY_OBJECT_OPERATIONS: ReadonlySet<string> = new Set(['list', 'get'])
export const READ_ONLY_MONGO_OPERATIONS: ReadonlySet<string> = new Set(['find', 'findOne', 'aggregate', 'countDocuments', 'listCollections'])

/** Database integration types (hand-built 'database' and the database connectors). */
export const DATABASE_INTEGRATION_TYPES: ReadonlySet<string> = new Set(['database', 'postgres', 'mssql', 'mysql', 'oracle', 'mongodb', 'snowflake'])

/** A reference refused because the caller only reads. */
export class ReadOnlyReferenceError extends Error {
  readonly status = 403
  readonly code = 'read_only'
  constructor(referenceName: string | null | undefined, what: string) {
    super(
      `"${referenceName || 'This reference'}" ${what}: it can run from workflows, form rule actions and buttons, table changes, agents and the API (with integrations.test), not as a read-only data source such as a report, a form lookup or a Data table source`,
    )
    this.name = 'ReadOnlyReferenceError'
  }
}

const READ_START = /^\s*(SELECT|WITH|SHOW|VALUES|TABLE|DESCRIBE|DESC|EXPLAIN)\b/i
const WRITE_WORD = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXEC|EXECUTE|CALL|INTO|COPY|PUT|LOCK|VACUUM|ANALYZE|REFRESH|SET|DECLARE|BEGIN|COMMIT|ROLLBACK|USE|ATTACH|DETACH|LOAD|UNLOAD|HANDLER|DO)\b/i

/** SQL with string literals, quoted identifiers and comments removed (for keyword scanning only). */
function sqlSkeleton(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/`[^`]*`/g, '``')
    .replace(/\[[^\]]*\]/g, '[]')
}

/**
 * Why a SQL statement may not run read-only (null: it may). One statement,
 * starting as a read, with no write keyword outside literals / quoted names
 * (catches mssql `WITH … DELETE`, `SELECT … INTO`, stacked statements).
 */
export function sqlReadOnlyProblem(sql: string): string | null {
  const text = String(sql ?? '').trim()
  if (!text) return 'has no SQL statement'
  const skeleton = sqlSkeleton(text).replace(/;\s*$/, '')
  if (skeleton.includes(';')) return 'runs more than one SQL statement'
  if (!READ_START.test(skeleton)) return 'runs a SQL statement that is not a query'
  const word = WRITE_WORD.exec(skeleton)
  if (word) return `runs a SQL statement that can change data (${word[1].toUpperCase()})`
  return null
}

/** Why a MongoDB operation may not run read-only (null: it may). */
export function mongoReadOnlyProblem(spec: any): string | null {
  const operation = String(spec?.operation ?? '')
  if (!READ_ONLY_MONGO_OPERATIONS.has(operation)) return `runs the MongoDB operation "${operation || 'unknown'}", which can change data`
  if (operation === 'aggregate') {
    const pipeline = Array.isArray(spec?.pipeline) ? spec.pipeline : []
    const text = typeof spec?.pipeline === 'string' ? spec.pipeline : JSON.stringify(pipeline)
    if (/"?\$(out|merge)"?\s*:/.test(text)) return 'runs a MongoDB aggregation that writes ($out / $merge)'
  }
  return null
}

/** Why an HTTP method may not run read-only (null: it may). */
export function httpMethodReadOnlyProblem(method: string): string | null {
  const m = String(method ?? '').trim().toUpperCase()
  if (READ_ONLY_HTTP_METHODS.has(m)) return null
  if (m.includes('{{')) return 'chooses its HTTP method at run time'
  return `sends an HTTP ${m || 'request'} (only GET, HEAD and OPTIONS run read-only)`
}

export type ReadVerdict = 'read' | 'write' | 'depends'

/**
 * A static verdict for offering a reference where only reads are allowed
 * (report source pickers): 'read' only when the reference can only read;
 * 'depends' when its inputs decide (a templated method, caller-written SQL,
 * a templated SFTP operation). The executor's run-time check is the
 * authority; this keeps writes out of pickers.
 *
 * `templateRisk`: the connector template's current risk (referenceRisk with
 * the definition), when the reference came from one.
 */
export function staticReferenceReadVerdict(
  ref: { request_config?: any } | null | undefined,
  integrationType: string | null | undefined,
  templateRisk?: 'read' | 'write' | 'destructive' | null,
): ReadVerdict {
  const rc = ref?.request_config
  if (!rc || typeof rc !== 'object') return 'depends'
  if (rc.connector_template && templateRisk) return templateRisk === 'read' ? 'read' : 'write'
  // Custom references: write kinds never; table sources compile a SELECT; operation sources by their request.
  if (rc.origin === 'custom' && rc.custom && typeof rc.custom === 'object') {
    const kind = String(rc.custom.kind ?? 'list')
    if (['create', 'update', 'upsert', 'delete', 'execute'].includes(kind)) return 'write'
    if (rc.custom.source?.type === 'table') return 'read'
  }
  if (rc._executor === 'object') {
    if (rc.table_id) return READ_ONLY_OBJECT_OPERATIONS.has(String(rc.operation ?? 'list')) ? 'read' : 'write'
    return 'read'
  }
  const path = String(rc.path_template ?? '')
  const esign = /^\/_internal\/esign\/(\w+)/.exec(path)
  if (esign) return READ_ONLY_ESIGN_OPERATIONS.has(esign[1]) ? 'read' : 'write'
  const sftp = /^\/_internal\/sftp\/(\w+)/.exec(path)
  if (sftp) {
    if (/"operation"\s*:\s*"\{\{/.test(String(rc.body_template ?? ''))) return 'depends'
    return READ_ONLY_SFTP_OPERATIONS.has(sftp[1].toLowerCase()) ? 'read' : 'write'
  }
  if (integrationType && DATABASE_INTEGRATION_TYPES.has(String(integrationType))) {
    const body = String(rc.body_template ?? '').trim()
    let spec: any = null
    if (body.startsWith('{')) { try { spec = JSON.parse(body) } catch { return 'depends' } }
    if (spec && typeof spec.operation === 'string') return mongoReadOnlyProblem(spec) ? 'write' : 'read'
    if (spec?.procedure || String(rc.method ?? '').toUpperCase() === 'EXEC') return 'write'
    const sql = typeof spec?.sql === 'string' ? spec.sql : !spec && body ? body : path.startsWith('/') ? '' : path
    if (!sql.trim()) return 'depends'
    if (/^\s*\{\{\s*\w+\s*\}\}\s*$/.test(sql)) return 'depends'
    return sqlReadOnlyProblem(sql.replace(/\{\{\s*[\w.]+\s*\}\}/g, '?')) ? 'write' : 'read'
  }
  const method = String(rc.method ?? 'GET')
  if (method.includes('{{')) return 'depends'
  return READ_ONLY_HTTP_METHODS.has(method.trim().toUpperCase()) ? 'read' : 'write'
}
