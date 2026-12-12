/**
 * Pen test 2026-12-09 round 2: the acting workspace is decided in ONE place.
 *
 * users.current_tenant_id / users.tenant_id still name a workspace after the
 * membership is deactivated or the workspace is suspended. Code that picks the
 * acting tenant from them (and then writes with the service role) acts there
 * anyway. lib/acting-tenant.ts asks the database instead
 * (get_current_tenant_id / acting_tenant_id_for), and fromSession / requireTenant
 * use the same rule.
 *
 * This scan fails when app/ or lib/ code reads either column outside the
 * files below, each allowlisted for a use that does NOT decide the acting
 * tenant. Adding a file here needs the same justification.
 */
import { describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname, '..')

/** Reads of users.current_tenant_id that don't decide the acting tenant. */
const CURRENT_TENANT_ALLOWED: Record<string, string> = {
  'lib/session-workspace.ts': 'stored current/home for the workspace theme and the dashboard auth-cache key (display)',
  'lib/services/workspace-address.ts': 'workspace switcher: compares the stored workspace with the address, then calls switch_tenant',
  'lib/dashboard-auth-cache.ts': 'browser cache key comparison',
  'lib/dashboard-auth-context.tsx': 'browser: keys per-workspace UI state (useWorkspaceId); every server read re-resolves',
  'lib/providers/auth/provisioning.ts': 'provisioning writes current_tenant_id',
  'lib/tenant-provisioning.ts': 'provisioning writes current_tenant_id',
  'lib/providers/auth/sso/accounts.ts': 'SSO account claim writes current_tenant_id',
  'lib/directory-sync/sync.ts': 'directory sync writes current_tenant_id',
  'lib/services/instance-admin/deletion.ts': 'workspace deletion moves people off the deleted workspace',
  'lib/admin/ops/extension-migrations.ts': 'lint message text for extension SQL',
}

/** Reads of users.tenant_id (home) that don't decide the acting tenant. */
const HOME_TENANT_ALLOWED: Record<string, string> = {
  'lib/providers/auth/provisioning.ts': 'invite join reads the stored home only to decide whether to move it (hasLiveHome); never the acting tenant',
  'lib/session-workspace.ts': 'stored current/home for the workspace theme and the dashboard auth-cache key (display)',
  'lib/services/workspace-address.ts': 'workspace switcher (stored workspace vs the address)',
  'app/actions/session.ts': 'switchWorkspace(null) switches to home through switch_tenant (which checks membership)',
  'app/actions/tasks.ts': "assignees' home workspace, to invite people from elsewhere",
  'lib/tenant-provisioning.ts': 'provisioning',
  'lib/tasks/multi-assignee-runtime.ts': "other people's membership of an already-resolved workspace",
  'lib/realtime/authorize.ts': 'home as an agent-run audience candidate, kept only while an active membership',
  'lib/services/onboarding.ts': 'joined-at date for the guide (display)',
  'lib/services/object-permissions.ts': "a grantee's membership of the caller's resolved workspace",
  'lib/services/instance-admin/reads.ts': 'instance admin listings',
  'lib/services/instance-admin/index.ts': 'instance admin statistics',
  'lib/services/instance-admin/deletion.ts': 'workspace deletion',
  'lib/directory-sync/consent.ts': 'directory join decision for another person',
  'lib/directory-sync/sync.ts': 'directory sync',
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

/** Strip comments, keep strings (selects live in strings). */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`])\/\/.*$/, '$1'))
    .join('\n')
}

/** A read or comparison of users.current_tenant_id (not get_current_tenant_id). */
export function readsCurrentTenant(src: string): boolean {
  return /(?<![A-Za-z_])current_tenant_id\b/.test(code(src))
}

/** A select of users.tenant_id: from('users') … .select('… tenant_id …'). */
export function readsHomeTenant(src: string): boolean {
  const text = code(src)
  const re = /from\(\s*['"`]users['"`]\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const tail = text.slice(m.index, m.index + 300)
    const stop = tail.search(/;|\n\s*\n/)
    const stmt = stop === -1 ? tail : tail.slice(0, stop)
    const sel = /\.select\(\s*['"`]([^'"`]*)['"`]/.exec(stmt)
    if (sel && /(^|[\s,(])tenant_id\b/.test(sel[1])) return true
  }
  return false
}

const files = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'lib'))]
  .map((f) => relative(ROOT, f).split('\\').join('/'))
  .filter((f) => f !== 'lib/database.types.ts')

describe('acting tenant source scan', () => {
  it('detectors catch the pattern and ignore the vetted function name', () => {
    expect(readsCurrentTenant(`const { data } = await db.from('users').select('current_tenant_id, tenant_id')`)).toBe(true)
    expect(readsCurrentTenant(`const t = profile?.current_tenant_id ?? profile?.tenant_id`)).toBe(true)
    expect(readsCurrentTenant(`await supabase.rpc('get_current_tenant_id')`)).toBe(false)
    expect(readsCurrentTenant(`// reads users.current_tenant_id\n/* current_tenant_id */`)).toBe(false)
    expect(readsHomeTenant(`await db.from('users').select('id, tenant_id').eq('id', me)`)).toBe(true)
    expect(readsHomeTenant(`await db\n  .from("users")\n  .select("tenant_id")\n  .eq("id", me)`)).toBe(true)
    expect(readsHomeTenant(`await db.from('users').select('id, email').eq('tenant_id', t)`)).toBe(false)
    expect(readsHomeTenant(`await db.from('tasks').select('id, tenant_id')`)).toBe(false)
  })

  it('no app/ or lib/ code reads users.current_tenant_id outside the allowlist', () => {
    const offenders = files.filter((f) => !CURRENT_TENANT_ALLOWED[f] && readsCurrentTenant(readFileSync(join(ROOT, f), 'utf8')))
    expect(offenders, 'decide the acting tenant with lib/acting-tenant.ts (sessionTenantId / actingTenantIdForUser), requireTenant or fromSession').toEqual([])
  })

  it('no app/ or lib/ code selects users.tenant_id outside the allowlist', () => {
    const offenders = files.filter((f) => !HOME_TENANT_ALLOWED[f] && readsHomeTenant(readFileSync(join(ROOT, f), 'utf8')))
    expect(offenders, 'decide the acting tenant with lib/acting-tenant.ts (sessionTenantId / actingTenantIdForUser), requireTenant or fromSession').toEqual([])
  })

  it('allowlist entries still exist and still need it (no stale entries)', () => {
    const stale = [
      ...Object.keys(CURRENT_TENANT_ALLOWED).filter((f) => !files.includes(f) || !readsCurrentTenant(readFileSync(join(ROOT, f), 'utf8'))),
      ...Object.keys(HOME_TENANT_ALLOWED).filter((f) => !files.includes(f) || !readsHomeTenant(readFileSync(join(ROOT, f), 'utf8'))),
    ]
    expect(stale).toEqual([])
  })
})

describe('lib/acting-tenant helpers', () => {
  it('sessionTenantId asks get_current_tenant_id and maps empty to null', async () => {
    const { sessionTenantId, requireSessionTenantId } = await import('@/lib/acting-tenant')
    const rpc = vi.fn(async () => ({ data: null, error: null }))
    expect(await sessionTenantId({ rpc })).toBeNull()
    expect(rpc).toHaveBeenCalledWith('get_current_tenant_id')
    await expect(requireSessionTenantId({ rpc })).rejects.toThrow('No tenant')
    const ok = { rpc: vi.fn(async () => ({ data: 't-1', error: null })) }
    expect(await requireSessionTenantId(ok)).toBe('t-1')
  })

  it('actingTenantIdForUser asks acting_tenant_id_for and refuses without a user', async () => {
    const { actingTenantIdForUser } = await import('@/lib/acting-tenant')
    const rpc = vi.fn(async () => ({ data: 't-2', error: null }))
    expect(await actingTenantIdForUser({ rpc }, 'u-1')).toBe('t-2')
    expect(rpc).toHaveBeenCalledWith('acting_tenant_id_for', { p_user_id: 'u-1' })
    expect(await actingTenantIdForUser({ rpc }, null)).toBeNull()
    const failing = { rpc: vi.fn(async () => ({ data: null, error: { message: 'boom' } })) }
    await expect(actingTenantIdForUser(failing, 'u-1')).rejects.toThrow('boom')
  })
})
