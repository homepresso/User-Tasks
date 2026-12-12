/**
 * Reporting lines: who manages whom in one workspace.
 *
 * The relationship is per workspace (users can belong to several):
 * user_memberships.manager_user_id names the member's manager in that
 * tenant. It is set in Settings → Team, through the API / MCP / CLI, or by
 * directory sync from the provider's manager attribute.
 *
 * A "manager" is anyone with at least one direct report. Indirect reports
 * (reports of reports) are walked breadth-first, cycle-safe and capped at
 * MAX_REPORTING_DEPTH levels — the database refuses cycles on write, the cap
 * and the visited set keep a bad import from looping here anyway.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped client rows */

export const MAX_REPORTING_DEPTH = 10

export interface ReportingLine {
  user_id: string
  manager_user_id: string | null
}

export interface ReportEntry {
  user_id: string
  /** 1 = direct report, 2 = report of a report, … */
  depth: number
  /** The report's own manager (the actor for depth 1). */
  manager_user_id: string
}

export interface ReportingIndex {
  managerOf: Map<string, string>
  reportsOf: Map<string, string[]>
}

export function buildReportingIndex(lines: readonly ReportingLine[]): ReportingIndex {
  const managerOf = new Map<string, string>()
  const reportsOf = new Map<string, string[]>()
  for (const line of lines) {
    const user = String(line.user_id ?? '')
    const manager = line.manager_user_id ? String(line.manager_user_id) : ''
    if (!user || !manager || user === manager) continue
    managerOf.set(user, manager)
    const list = reportsOf.get(manager)
    if (list) list.push(user)
    else reportsOf.set(manager, [user])
  }
  return { managerOf, reportsOf }
}

/** Direct (and with `indirect`, all transitive) reports of `managerId`. */
export function listReports(index: ReportingIndex, managerId: string, options: { indirect?: boolean; maxDepth?: number } = {}): ReportEntry[] {
  const maxDepth = options.indirect ? Math.max(1, Math.min(options.maxDepth ?? MAX_REPORTING_DEPTH, MAX_REPORTING_DEPTH)) : 1
  const seen = new Set<string>([managerId])
  const out: ReportEntry[] = []
  let frontier: Array<{ id: string; depth: number }> = [{ id: managerId, depth: 0 }]
  while (frontier.length) {
    const next: Array<{ id: string; depth: number }> = []
    for (const { id, depth } of frontier) {
      if (depth >= maxDepth) continue
      for (const report of index.reportsOf.get(id) ?? []) {
        if (seen.has(report)) continue
        seen.add(report)
        out.push({ user_id: report, depth: depth + 1, manager_user_id: id })
        next.push({ id: report, depth: depth + 1 })
      }
    }
    frontier = next
  }
  return out
}

/** `userId`'s managers, nearest first (cycle-safe, capped). */
export function managerChain(index: ReportingIndex, userId: string, maxDepth = MAX_REPORTING_DEPTH): string[] {
  const chain: string[] = []
  const seen = new Set<string>([userId])
  let current = index.managerOf.get(userId)
  while (current && !seen.has(current) && chain.length < maxDepth) {
    chain.push(current)
    seen.add(current)
    current = index.managerOf.get(current)
  }
  return chain
}

/** True when `managerId` is in `userId`'s manager chain (direct, or indirect with `indirect`). */
export function isInManagerChain(index: ReportingIndex, managerId: string, userId: string, options: { indirect?: boolean } = { indirect: true }): boolean {
  if (!managerId || !userId || managerId === userId) return false
  const chain = managerChain(index, userId, options.indirect === false ? 1 : MAX_REPORTING_DEPTH)
  return chain.includes(managerId)
}

/** Would making `managerId` the manager of `userId` close a loop? */
export function wouldCreateCycle(index: ReportingIndex, userId: string, managerId: string | null): boolean {
  if (!managerId) return false
  if (managerId === userId) return true
  // A loop exists when userId is already in managerId's chain.
  return managerChain(index, managerId, 1000).includes(userId)
}

/** Rows per page when reading reporting lines (at most the server's max_rows, 1,000 by default). */
export const REPORTING_LINES_PAGE = 1000

/**
 * Active members' reporting lines in one workspace, every one of them: read
 * in user_id keyset pages, because one unpaged select is silently cut at
 * PostgREST max_rows (1,000), which made manager chains (task visibility,
 * My team, Active tasks) wrong in larger workspaces.
 */
export async function loadReportingLines(db: any, tenantId: string): Promise<ReportingLine[]> {
  const out: ReportingLine[] = []
  let after: string | null = null
  for (;;) {
    let query = db
      .from('user_memberships')
      .select('user_id, manager_user_id')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
    if (after) query = query.gt('user_id', after)
    const { data, error } = await query.order('user_id', { ascending: true }).limit(REPORTING_LINES_PAGE)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as any[]
    for (const row of rows) out.push({ user_id: String(row.user_id), manager_user_id: row.manager_user_id ? String(row.manager_user_id) : null })
    if (rows.length < REPORTING_LINES_PAGE) return out
    after = String(rows[rows.length - 1].user_id)
  }
}

/**
 * How long one client's index of a workspace is reused. Authorisation loaded
 * the whole workspace's reporting lines on EVERY check (one task page or
 * action runs several: canViewTask, describeTaskAccess, authorizeTaskAction
 * …), each a full keyset read of user_memberships. Within a second the same
 * client gets the same index; manager changes made through the services
 * drop it at once (forgetReportingIndex).
 */
export const REPORTING_INDEX_TTL_MS = 1000

const indexCache = new WeakMap<object, Map<string, { at: number; index: Promise<ReportingIndex> }>>()

export async function loadReportingIndex(db: any, tenantId: string): Promise<ReportingIndex> {
  if (!db || typeof db !== 'object') return buildReportingIndex(await loadReportingLines(db, tenantId))
  let perClient = indexCache.get(db)
  if (!perClient) indexCache.set(db, (perClient = new Map()))
  const now = Date.now()
  for (const [key, entry] of perClient) if (now - entry.at >= REPORTING_INDEX_TTL_MS) perClient.delete(key)
  const hit = perClient.get(tenantId)
  if (hit) return hit.index
  const index = loadReportingLines(db, tenantId).then(buildReportingIndex)
  perClient.set(tenantId, { at: now, index })
  // A failed read is not reused.
  index.catch(() => { if (perClient!.get(tenantId)?.index === index) perClient!.delete(tenantId) })
  return index
}

/** Drop the reused reporting index of a workspace (after its reporting lines changed). */
export function forgetReportingIndex(db: any, tenantId: string): void {
  if (db && typeof db === 'object') indexCache.get(db)?.delete(tenantId)
}

/** The workspace manager of the user who started a run (null without one, or for a non-uuid). */
export async function managerOfInitiator(db: any, tenantId: string, userId: unknown): Promise<string | null> {
  const id = typeof userId === 'string' ? userId : ''
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null
  const { data } = await db.from('user_memberships').select('manager_user_id').eq('tenant_id', tenantId).eq('user_id', id).maybeSingle()
  return typeof data?.manager_user_id === 'string' ? data.manager_user_id : null
}

/**
 * The workspace manager of a member, from the workspace's reporting lines
 * (user_memberships.manager_user_id, not the legacy global users.manager_id):
 * null when the member has no manager there, or the manager is not an
 * active member of that workspace.
 */
export async function workspaceManagerOf(db: any, tenantId: string | null | undefined, userId: unknown): Promise<string | null> {
  if (!tenantId) return null
  const managerId = await managerOfInitiator(db, tenantId, userId)
  if (!managerId) return null
  const { data } = await db.from('user_memberships').select('user_id').eq('tenant_id', tenantId).eq('user_id', managerId).eq('is_active', true).maybeSingle()
  return data?.user_id ? managerId : null
}
