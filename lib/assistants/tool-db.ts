/**
 * Which database client the Agent's OWN tool reads use (server only).
 *
 * The Agent's tools mostly call services (MCP tools bound to the person,
 * lib/services/*), which check permissions and grants themselves on the
 * service-role client with explicit tenant filters. A few tools also read
 * tables directly — people and team names for cards and pickers
 * (lib/assistants/assignment.ts, tools/task-assign.ts). Those reads are
 * tenant-filtered and permission-gated in code; with
 *
 *   AGENT_TOOLS_USER_CLIENT=1   (default off)
 *
 * they run on the signed-in person's own session client instead, so Postgres
 * row-level security backs them too (the same rows the app shows them).
 *
 * Only plain table reads switch. Service-role-only paths stay on the service
 * client whatever the flag says: every write, the services' own reads
 * (serviceRoleClient), grant reads (object_permissions), security-definer
 * RPCs granted to the service role (can_view_run_progress — the process
 * view), usage / settings rows, and anything run outside a browser session
 * (background jobs: no session client — the service client is used).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getDb, type ServiceContext } from '@/lib/services/context'

/** AGENT_TOOLS_USER_CLIENT=1 / true / on: the Agent's own table reads run on the person's session (RLS) client. */
export function agentToolsUseUserClient(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(String(env.AGENT_TOOLS_USER_CLIENT ?? '').trim())
}

/**
 * The client for the Agent's own table reads: the person's session client
 * when the flag is on and this request has one (a signed-in session), else
 * the service client given.
 */
export function agentReadDb(ctx: ServiceContext, serviceDb: SupabaseClient, env: Record<string, string | undefined> = process.env): SupabaseClient {
  if (!agentToolsUseUserClient(env) || ctx.authKind !== 'session') return serviceDb
  return getDb(ctx) as unknown as SupabaseClient
}
