import { expandPermissions } from '@/lib/permissions'

/**
 * The credential ceiling of an agent run (pen test SURF-AG-1 / AG-3): when an
 * API key or OAuth token starts a run, the agent's tools can never do more
 * than that credential could do directly — its permissions (key permissions
 * or OAuth scopes, already intersected with the person's live roles by
 * lib/api-auth.ts) and its resource allowlists (table_ids / workflow_ids).
 * The agent's own grants and the acting person's roles still apply on top.
 *
 * One helper for every on-behalf path: REST execute (sync, stream, async
 * queue), MCP agents_execute and the agent queue (which carries it in the
 * job's options). A session run (the person themselves) has no ceiling
 * beyond the person's roles.
 */
export interface CredentialCeiling {
  /** Permissions the credential holds (expanded). */
  permissions: string[]
  /** Data tables the credential is limited to (empty: any). */
  tableIds: string[]
  /** Workflows the credential is limited to (empty: any). */
  workflowIds: string[]
}

interface CeilingSource {
  authKind?: string | null
  permissions?: ReadonlySet<string> | readonly string[] | null
  resourceScopes?: { table_ids?: readonly string[] | null; workflow_ids?: readonly string[] | null } | null
}

const CREDENTIAL_KINDS = new Set(['api_key', 'oauth'])

/** The ceiling of a service context / API auth, or null (session, job, internal). */
export function credentialCeiling(ctx: CeilingSource | null | undefined): CredentialCeiling | null {
  if (!ctx || !CREDENTIAL_KINDS.has(String(ctx.authKind ?? ''))) return null
  if (!ctx.permissions) return null
  return {
    permissions: expandPermissions([...ctx.permissions]),
    tableIds: [...(ctx.resourceScopes?.table_ids ?? [])].map(String),
    workflowIds: [...(ctx.resourceScopes?.workflow_ids ?? [])].map(String),
  }
}

/** A ceiling stored in a queued job's options (JSON), or null. */
export function ceilingFromJson(raw: unknown): CredentialCeiling | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.permissions)) return null
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])
  return { permissions: list(r.permissions), tableIds: list(r.tableIds), workflowIds: list(r.workflowIds) }
}

/** Permissions in `required` the ceiling lacks (none without a ceiling). */
export function beyondCeiling(ceiling: CredentialCeiling | null | undefined, required: readonly string[]): string[] {
  if (!ceiling) return []
  const held = new Set(ceiling.permissions)
  return required.filter((p) => !held.has(p))
}

export function ceilingAllowsTable(ceiling: CredentialCeiling | null | undefined, tableId: string): boolean {
  return !ceiling || ceiling.tableIds.length === 0 || ceiling.tableIds.includes(tableId)
}

export function ceilingAllowsWorkflow(ceiling: CredentialCeiling | null | undefined, workflowId: string): boolean {
  return !ceiling || ceiling.workflowIds.length === 0 || ceiling.workflowIds.includes(workflowId)
}
