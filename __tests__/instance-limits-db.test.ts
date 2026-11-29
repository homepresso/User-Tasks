/**
 * Instance limits against a real database (migration 20270205110000): the
 * key CHECK, the service-role-only overrides table, changes through the
 * app's own service client (DB_PROVIDER=postgres) and the admin CLI, the
 * audit rows they write, cache reloads, and that a deleted workspace takes
 * its overrides with it.
 *
 * Runs only when EVENT_STREAM_DB_URL is set; the suite points the app's
 * service client at the same database (DB_PROVIDER=postgres, DATABASE_URL). Rows are committed and
 * removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const TENANT = '0a4f0000-0000-4000-8000-0000000001a1'
const ADMIN = { userId: '0a4f0000-0000-4000-8000-0000000001a2', email: 'limits-admin@example.com', via: 'api' as const }
const KEYS = ['imports.max_rows', 'uploads.form_attachment_max_mb', 'reports.export_max_rows']

async function cleanup(db: Client) {
  await db.query(`DELETE FROM public.instance_settings WHERE key LIKE 'limits.%'`)
  await db.query('DELETE FROM public.tenant_limit_overrides WHERE tenant_id = $1', [TENANT])
  await db.query(`DELETE FROM public.instance_admin_audit WHERE action LIKE 'limits.%' AND (admin_user_id = $1 OR admin_email LIKE 'cli:%limits-db%')`, [ADMIN.userId])
  await db.query('DELETE FROM public.object_audit_log WHERE tenant_id = $1', [TENANT])
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

// The app's service client goes to this same database through the postgres db
// provider. The supabase db CI variants set neither DATABASE_URL nor a Supabase
// URL / service key for the app, so point it here for the suite.
const ENV_KEYS = ['DB_PROVIDER', 'DATABASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}

describe.skipIf(!DB_URL)('instance limits (real database)', () => {
  const db = new Client({ connectionString: DB_URL })

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    process.env.DB_PROVIDER = 'postgres'
    process.env.DATABASE_URL = DB_URL
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'limits db', 'limits-db')`, [TENANT])
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
    const { closePostgresDb } = await import('@/lib/providers/db/postgres')
    await closePostgresDb()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }, 60_000)

  it('instance_settings accepts limits.<category>.<name> keys and still refuses malformed ones', async () => {
    await db.query(`INSERT INTO public.instance_settings (key, value) VALUES ('limits.imports.max_rows', '60000'::jsonb)`)
    await expect(db.query(`INSERT INTO public.instance_settings (key, value) VALUES ('limits.Imports', '1'::jsonb)`)).rejects.toThrow(/check constraint/)
    await expect(db.query(`INSERT INTO public.instance_settings (key, value) VALUES ('limits.a.b.c', '1'::jsonb)`)).rejects.toThrow(/check constraint/)
    await db.query(`DELETE FROM public.instance_settings WHERE key = 'limits.imports.max_rows'`)
  })

  it('tenant_limit_overrides is service-role only (RLS on, no grants to anon / authenticated)', async () => {
    const { rows: [t] } = await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.tenant_limit_overrides'::regclass`)
    expect(t.relrowsecurity).toBe(true)
    for (const role of ['anon', 'authenticated']) {
      const { rows } = await db.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])
      if (!rows.length) continue
      const { rows: [p] } = await db.query(`SELECT has_table_privilege($1, 'public.tenant_limit_overrides', 'SELECT') AS r, has_table_privilege($1, 'public.tenant_limit_overrides', 'INSERT') AS w`, [role])
      expect(p).toEqual({ r: false, w: false })
    }
    await expect(db.query(`INSERT INTO public.tenant_limit_overrides (tenant_id, key, value) VALUES ($1, 'uploads.x', -1)`, [TENANT])).rejects.toThrow(/check constraint/)
  })

  it('changes through the app (service client): instance value, workspace override, reset — audited, and read back through the cache', async () => {
    const { setInstanceLimit, setWorkspaceLimit, resetWorkspaceLimit, resetInstanceLimit, listLimitHistory, resetLimitAdminForTests } = await import('@/lib/limits/admin')
    const { getLimit, primeLimits } = await import('@/lib/limits/server')
    const { limitValue } = await import('@/lib/limits/state')
    resetLimitAdminForTests()

    expect(await getLimit('imports.max_rows')).toBe(50_000)
    const set = await setInstanceLimit(ADMIN, 'imports.max_rows', 120_000, 'db test')
    expect(set).toMatchObject({ outcome: 'ok', new_value: 120_000 })
    const { rows: [stored] } = await db.query(`SELECT value, updated_by FROM public.instance_settings WHERE key = 'limits.imports.max_rows'`)
    expect(stored).toEqual({ value: 120_000, updated_by: ADMIN.userId })
    expect(limitValue('imports.max_rows')).toBe(120_000)

    await setWorkspaceLimit(ADMIN, TENANT, 'uploads.form_attachment_max_mb', 40, 'drawings')
    const { rows: overrides } = await db.query('SELECT key, value::float8 AS value FROM public.tenant_limit_overrides WHERE tenant_id = $1', [TENANT])
    expect(overrides).toEqual([{ key: 'uploads.form_attachment_max_mb', value: 40 }])
    expect(await getLimit('uploads.form_attachment_max_mb', { tenantId: TENANT })).toBe(40)
    expect(await getLimit('uploads.form_attachment_max_mb')).toBe(25)

    // A write that bypasses this process (another replica, the CLI) is seen after the cache reloads.
    await db.query(`UPDATE public.instance_settings SET value = '130000'::jsonb WHERE key = 'limits.imports.max_rows'`)
    const { invalidateInstanceSettingsCache } = await import('@/lib/config/instance-settings')
    invalidateInstanceSettingsCache()
    await primeLimits()
    expect(limitValue('imports.max_rows')).toBe(130_000)

    await resetWorkspaceLimit(ADMIN, TENANT, 'uploads.form_attachment_max_mb', 'done')
    expect(await getLimit('uploads.form_attachment_max_mb', { tenantId: TENANT })).toBe(25)
    await resetInstanceLimit(ADMIN, 'imports.max_rows', 'done')
    expect(await getLimit('imports.max_rows')).toBe(50_000)

    const history = await listLimitHistory({ limit: 20 })
    const mine = history.filter((h) => h.admin_email === ADMIN.email)
    expect(mine.map((h) => h.action).sort()).toEqual(['limits.reset', 'limits.set', 'limits.workspace_reset', 'limits.workspace_set'])
    expect(mine.find((h) => h.action === 'limits.workspace_set')).toMatchObject({ workspace_id: TENANT, new_value: 40, reason: 'drawings' })
    const { rows: wsAudit } = await db.query(`SELECT action, actor_id, metadata->>'support_admin' AS admin FROM public.object_audit_log WHERE tenant_id = $1 ORDER BY created_at`, [TENANT])
    expect(wsAudit).toEqual([
      { action: 'support.limits', actor_id: null, admin: ADMIN.email },
      { action: 'support.limits', actor_id: null, admin: ADMIN.email },
    ])
  }, 60_000)

  it('the admin CLI sets, shows and resets over its own connection, audited as cli:<actor>', async () => {
    const { runLimitsCommand } = await import('@/packages/admin/src/limits-cli')
    const out: string[] = []
    const err: string[] = []
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env: {} as NodeJS.ProcessEnv }
    const opts = { actor: 'limits-db-test' }
    expect(await runLimitsCommand('set', ['reports.export_max_rows', '200000'], db, opts, io)).toBe(0)
    expect(out.join('\n')).toMatch(/reports\.export_max_rows: \(unset\) → 200000/)
    expect(await runLimitsCommand('set', ['reports.export_max_rows', '5000000'], db, opts, io)).toBe(2)
    expect(err.join('\n')).toMatch(/from 1000 to 1000000/)
    expect(await runLimitsCommand('set', ['uploads.form_attachment_max_mb', '30'], db, { ...opts, tenant: TENANT }, io)).toBe(0)
    expect(await runLimitsCommand('set', ['imports.max_columns', '300'], db, { ...opts, tenant: TENANT }, io)).toBe(2)
    out.length = 0
    expect(await runLimitsCommand('get', ['uploads.form_attachment_max_mb'], db, { ...opts, tenant: TENANT, json: true }, io)).toBe(0)
    expect(JSON.parse(out.join('\n'))).toMatchObject({ value: 30, source: 'workspace' })
    expect(await runLimitsCommand('reset', ['reports.export_max_rows'], db, opts, io)).toBe(0)
    expect(await runLimitsCommand('reset', ['uploads.form_attachment_max_mb'], db, { ...opts, tenant: TENANT }, io)).toBe(0)
    const { rows } = await db.query(`SELECT action, outcome, admin_user_id, via FROM public.instance_admin_audit WHERE admin_email = 'cli:limits-db-test' ORDER BY id`)
    expect(rows.map((r: any) => `${r.action}:${r.outcome}`)).toEqual([
      'limits.set:ok', 'limits.set:refused', 'limits.workspace_set:ok', 'limits.workspace_set:refused', 'limits.reset:ok', 'limits.workspace_reset:ok',
    ])
    expect(rows.every((r: any) => r.via === 'cli' && r.admin_user_id === '00000000-0000-0000-0000-000000000000')).toBe(true)
    const { rows: left } = await db.query(`SELECT count(*)::int AS n FROM public.instance_settings WHERE key = 'limits.reports.export_max_rows'`)
    expect(left[0].n).toBe(0)
  }, 60_000)

  it('deleting a workspace removes its overrides', async () => {
    await db.query(`INSERT INTO public.tenant_limit_overrides (tenant_id, key, value) VALUES ($1, 'imports.max_rows', 70000)`, [TENANT])
    await db.query('DELETE FROM public.object_audit_log WHERE tenant_id = $1', [TENANT])
    await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
    const { rows } = await db.query('SELECT count(*)::int AS n FROM public.tenant_limit_overrides WHERE tenant_id = $1', [TENANT])
    expect(rows[0].n).toBe(0)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'limits db', 'limits-db')`, [TENANT])
  })

  it('every registry key fits the database CHECKs', async () => {
    const { LIMITS, limitSettingKey } = await import('@/lib/limits/registry')
    await db.query('BEGIN')
    try {
      for (const def of LIMITS) {
        await db.query(`INSERT INTO public.instance_settings (key, value) VALUES ($1, $2::jsonb)`, [limitSettingKey(def.key), JSON.stringify(def.default)])
        await db.query(`INSERT INTO public.tenant_limit_overrides (tenant_id, key, value) VALUES ($1, $2, $3)`, [TENANT, def.key, def.default])
      }
    } finally {
      await db.query('ROLLBACK')
    }
    expect(KEYS.length).toBe(3)
  })
})
