import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Pen test F-10 / F-12 tenant and self-grant checks that live in queries and
 * SQL (the service behaviour is covered in services-governance and
 * roles-privilege-ceiling).
 */
const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

describe('F-12: form report control reads the report in this workspace only', () => {
  it('filters reports by tenant_id as well as id', () => {
    const src = read('lib/services/form-control-report.ts')
    const q = src.slice(src.indexOf(".from('reports')"), src.indexOf('.maybeSingle()', src.indexOf(".from('reports')")))
    expect(q).toMatch(/\.eq\('id', reportId\)/)
    expect(q).toMatch(/\.eq\('tenant_id', ctx\.tenantId\)/)
  })
})

describe('migration 20270217120000', () => {
  const sql = read('supabase/migrations/20270217120000_team_self_add_and_app_version_tenant.sql')
  it('user_teams_insert refuses a self-add without team.change_roles', () => {
    const policy = sql.slice(sql.indexOf('CREATE POLICY user_teams_insert'), sql.indexOf(';', sql.indexOf('CREATE POLICY user_teams_insert')))
    expect(policy).toMatch(/user_id IS DISTINCT FROM \(SELECT auth\.uid\(\)\)/)
    expect(policy).toMatch(/rls_perm_tenant_ids\(ARRAY\['team\.change_roles'\]\)/)
  })
  it('app_published_version answers only for the caller\'s visible workspaces', () => {
    const fn = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.app_published_version'), sql.indexOf('$$;'))
    expect(fn).toMatch(/SECURITY DEFINER/)
    expect(fn).toMatch(/a\.tenant_id = ANY \(\(SELECT public\.rls_visible_tenant_ids\(\)\)::uuid\[\]\)/)
  })
  it('org CSV import uses the same self-add guard as the team service', () => {
    expect(read('lib/services/org-import.ts')).toMatch(/if \(!mayAddToTeam\(ctx, op\.user_id\)\)/)
  })
})
