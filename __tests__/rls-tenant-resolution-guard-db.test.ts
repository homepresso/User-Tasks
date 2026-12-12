/**
 * Catalog guard for the classes behind pen test 2026-12-09 F-1, F-2 and F-9.
 * It reads the live catalog (pg_policies, pg_proc, storage policies, table
 * privileges) and fails when a migration brings one of them back:
 *
 *  (a) a policy resolves the caller's workspace from users.tenant_id /
 *      users.current_tenant_id (a deactivated member or a suspended
 *      workspace kept access, F-2) — directly, or through a public function
 *      it calls (transitively). Use rls_member_tenant_ids(),
 *      rls_visible_tenant_ids(), rls_perm_tenant_ids(),
 *      get_current_tenant_id() or user_is_active_member(): the vetted
 *      resolvers, which honour inactive memberships and deleted workspaces.
 *  (b) a storage.objects policy has no tenant predicate (the task-files
 *      Critical, F-1). Only SELECT on the public brand-asset buckets is exempt.
 *  (c) end users can INSERT / UPDATE / DELETE the audit and log tables (F-9).
 *
 * Deactivated and suspended callers are covered table by table in the RLS
 * snapshot (__tests__/rls-semantics-db.test.ts: a_deactivated, a_suspended).
 *
 * Runs only against a LOCAL stack: EVENT_STREAM_DB_URL=postgresql://… npx vitest run __tests__/rls-tenant-resolution-guard-db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL

/** Functions that may read users.tenant_id / current_tenant_id: each checks membership state and deleted workspaces. */
const VETTED_RESOLVERS = new Set(['get_current_tenant_id', 'get_user_tenant_ids', 'user_is_active_member', 'task_view_member_tenant_ids'])

/** Buckets whose objects are public brand assets (logos, fonts): a bucket-only SELECT policy is intended. */
const PUBLIC_ASSET_BUCKETS = new Set(['logos', 'brand-fonts'])

/** A tenant predicate in a storage policy. */
const TENANT_PREDICATE = /\b(user_has_tenant_permission|is_active_tenant_member|rls_member_tenant_ids|rls_visible_tenant_ids|rls_perm_tenant_ids|get_user_tenant_ids|get_current_tenant_id)\s*\(/i

const AUDIT_AND_LOG_TABLES = ['object_audit_log', 'permission_audit_log', 'lifecycle_events', 'workflow_logs', 'integration_call_logs']

/**
 * Does SQL text resolve a workspace from the users row? True for a read of
 * `<alias>.tenant_id` / `<alias>.current_tenant_id` where the alias names
 * public.users, `users.tenant_id`, or a bare current_tenant_id column.
 */
export function readsUserTenant(sql: string): string | null {
  const text = sql.replace(/--[^\n]*/g, ' ')
  const aliases = new Set(['users'])
  for (const m of text.matchAll(/\b(?:from|join)\s+(?:public\.)?users\b(?:\s+(?:as\s+)?(?!where\b|on\b|join\b|left\b|inner\b|cross\b)([a-z_][a-z0-9_]*))?/gi)) {
    if (m[1]) aliases.add(m[1].toLowerCase())
  }
  for (const m of text.matchAll(/\b([a-z_][a-z0-9_]*)\.(current_tenant_id|tenant_id)\b/gi)) {
    if (aliases.has(m[1].toLowerCase())) return m[0]
  }
  const bare = /(?<![\w.])current_tenant_id\b(?!\s*\()/i.exec(text.replace(/\bget_current_tenant_id\b/gi, ''))
  if (bare && /\b(?:from|join)\s+(?:public\.)?users\b/i.test(text)) return bare[0]
  return null
}

describe('readsUserTenant (pure)', () => {
  it('flags the legacy policy shape', () => {
    expect(readsUserTenant('tenant_id = ANY ((SELECT ARRAY[u.tenant_id, COALESCE(u.current_tenant_id, u.tenant_id)] FROM users u WHERE u.id = auth.uid()))')).toBe('u.tenant_id')
    expect(readsUserTenant('select 1 from public.users where users.tenant_id = p')).toBe('users.tenant_id')
  })
  it('accepts the vetted resolvers and unrelated users reads', () => {
    expect(readsUserTenant('tenant_id = ANY ((SELECT rls_member_tenant_ids())::uuid[])')).toBeNull()
    expect(readsUserTenant('tenant_id = (SELECT get_current_tenant_id())')).toBeNull()
    expect(readsUserTenant('au.principal_id = (SELECT u.team_id FROM public.users u WHERE u.id = me.uid) AND ur.tenant_id = app.tenant_id')).toBeNull()
  })
})

describe.skipIf(!DB_URL)('RLS tenant-resolution catalog guard (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  const functions = new Map<string, string>()

  beforeAll(async () => {
    await db.connect()
    const { rows } = await db.query<{ name: string; src: string }>(`
      SELECT p.proname AS name, string_agg(p.prosrc, E'\\n') AS src
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f'
       GROUP BY p.proname`)
    for (const r of rows) functions.set(r.name, r.src)
  })
  afterAll(async () => { await db.end() })

  /** Public functions `sql` calls, and everything they call in turn. */
  function calledFunctions(sql: string): Set<string> {
    const seen = new Set<string>()
    const queue = [sql]
    while (queue.length) {
      const text = queue.pop()!
      for (const m of text.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)) {
        const name = m[1].toLowerCase()
        if (seen.has(name) || !functions.has(name)) continue
        seen.add(name)
        if (!VETTED_RESOLVERS.has(name)) queue.push(functions.get(name)!)
      }
    }
    return seen
  }

  it('(a) no policy resolves the workspace from users.tenant_id / current_tenant_id', async () => {
    const { rows } = await db.query<{ schemaname: string; tablename: string; policyname: string; expr: string }>(`
      SELECT schemaname, tablename, policyname, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS expr
        FROM pg_policies WHERE schemaname IN ('public', 'storage')`)
    expect(rows.length).toBeGreaterThan(100)
    const offenders: string[] = []
    for (const p of rows) {
      const direct = readsUserTenant(p.expr)
      if (direct) offenders.push(`${p.schemaname}.${p.tablename} "${p.policyname}": ${direct}`)
      for (const fn of calledFunctions(p.expr)) {
        if (VETTED_RESOLVERS.has(fn)) continue
        const hit = readsUserTenant(functions.get(fn)!)
        if (hit) offenders.push(`${p.schemaname}.${p.tablename} "${p.policyname}" via ${fn}(): ${hit}`)
      }
    }
    expect([...new Set(offenders)]).toEqual([])
  })

  it('(b) every storage.objects policy has a tenant predicate (public brand-asset reads aside)', async () => {
    const { rows } = await db.query<{ policyname: string; cmd: string; expr: string }>(`
      SELECT policyname, cmd, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS expr
        FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'`)
    const offenders = rows.filter((p) => {
      if (TENANT_PREDICATE.test(p.expr)) return false
      const buckets = [...p.expr.matchAll(/bucket_id\s*=\s*'([^']+)'/g)].map((m) => m[1])
      const publicAssetRead = p.cmd === 'SELECT' && buckets.length > 0 && buckets.every((b) => PUBLIC_ASSET_BUCKETS.has(b))
      return !publicAssetRead
    }).map((p) => `${p.policyname} (${p.cmd}): ${p.expr.trim()}`)
    expect(offenders).toEqual([])
  })

  it('(c) end users cannot write the audit and log tables', async () => {
    const { rows } = await db.query<{ tbl: string; role: string; priv: string }>(`
      SELECT t AS tbl, r AS role, p AS priv
        FROM unnest($1::text[]) t, unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
       WHERE has_table_privilege(r, 'public.' || t, p)`, [AUDIT_AND_LOG_TABLES])
    expect(rows.map((r) => `${r.role} ${r.priv} ${r.tbl}`)).toEqual([])
  })

  it('F-8: get_user_permissions() answers only for an active membership of a live workspace', async () => {
    const tenant = '6d1f0000-0000-4000-8000-00000000f008'
    const user = '6d1f0000-0000-4000-8000-00000000a008'
    const role = '6d1f0000-0000-4000-8000-00000000b008'
    await db.query('BEGIN')
    try {
      await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'F-8 guard', 'f8-guard-tenant')`, [tenant])
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, 'f8-guard@rls.test', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user])
      await db.query('DELETE FROM public.user_memberships WHERE user_id = $1', [user])
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [user, tenant])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true)`, [user, tenant])
      await db.query(`INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, 'F-8 guard', 'f8-guard', ARRAY['agents.view'])`, [role, tenant])
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [tenant, user, role])
      const perms = async () => {
        await db.query('SAVEPOINT p')
        await db.query('SET LOCAL ROLE authenticated')
        await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated' })])
        const { rows: [r] } = await db.query<{ p: string[] }>('SELECT public.get_user_permissions() AS p')
        const { rows: [e] } = await db.query<{ p: string[] }>('SELECT public.get_user_permissions($1) AS p', [tenant])
        await db.query('ROLLBACK TO SAVEPOINT p')
        return [r.p, e.p]
      }
      expect(await perms()).toEqual([['agents.view'], ['agents.view']])
      await db.query('UPDATE public.tenants SET deleted_at = now() WHERE id = $1', [tenant])
      expect(await perms()).toEqual([[], []])
      await db.query('UPDATE public.tenants SET deleted_at = NULL WHERE id = $1', [tenant])
      await db.query('UPDATE public.user_memberships SET is_active = false WHERE user_id = $1', [user])
      expect(await perms()).toEqual([[], []])
    } finally {
      await db.query('ROLLBACK')
    }
  })

  it('connector credentials are not readable by end users', async () => {
    const { rows } = await db.query<{ role: string }>(`
      SELECT r AS role FROM unnest(ARRAY['anon', 'authenticated']) r
       WHERE has_column_privilege(r, 'public.tenant_connectors', 'credentials', 'SELECT')`)
    expect(rows).toEqual([])
  })
})
