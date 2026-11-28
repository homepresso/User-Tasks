/**
 * Directory sync in a workspace with more than 1,000 linked directory users,
 * against a real database (2026-11-28 uncovered-areas review).
 *
 * The sync read its memory (directory_links) and the members' reporting lines
 * in one select each. The data API returns at most max_rows (1,000) and does
 * not say it cut the result, so past 1,000 links:
 *  - a user disabled in the directory whose link was past the cut kept their
 *    membership and role (never deprovisioned);
 *  - managers of users past the cut were never set.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

/* eslint-disable @typescript-eslint/no-explicit-any -- test fixtures */

const USERS = 1100
const TENANT = '0a4f0000-0000-4000-8000-0000000000a7'
const uid = (i: number) => `0a4f0000-0000-4000-9000-${String(i).padStart(12, '0')}`
const ext = (i: number) => `okta-${String(i).padStart(5, '0')}`

const directory = vi.hoisted(() => ({ users: [] as any[] }))

vi.mock('@/lib/directory-sync/connection', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDirectoryConnection: vi.fn(async () => ({
    id: 'conn', provider: 'okta', orgName: 'Test', syncGroups: false, autoProvision: false,
    importOrgUnits: false, importProfiles: false, lastSyncAt: null, lastSyncStats: null, isEnabled: true,
    settings: {}, deltaCursor: null, lastFullSyncAt: null, credentials: { org_url: 'https://example.invalid', api_token: 'x' },
  })),
  resolveCredentialRefs: vi.fn(async (_t: string, c: unknown) => c),
  updateDirectorySyncState: vi.fn(async () => undefined),
}))
vi.mock('@/lib/directory-sync/okta', () => ({
  createOktaClient: () => ({
    verify: async () => ({ orgName: 'Test' }),
    listUsers: async () => directory.users,
    listGroups: async () => [],
    listGroupMemberIds: async () => [],
  }),
}))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => undefined) }))
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: vi.fn() }))

import { runDirectorySync } from '@/lib/directory-sync/sync'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

async function cleanup(db: Client) {
  for (const t of ['directory_links', 'user_roles', 'user_memberships']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.users WHERE tenant_id = $1', [TENANT]).catch(() => undefined)
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('directory sync with more than 1,000 linked users (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf dir', 'perf-dir-1000')`, [TENANT])
    await db.query(
      `INSERT INTO public.users (id, tenant_id, email, display_name)
       SELECT ('0a4f0000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid, $1, 'dir' || g || '@example.test', 'User ' || g
         FROM generate_series(1, $2::int) g`, [TENANT, USERS])
    await db.query(
      `INSERT INTO public.user_memberships (user_id, tenant_id, is_active)
       SELECT ('0a4f0000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid, $1, true FROM generate_series(1, $2::int) g`, [TENANT, USERS])
    await db.query(
      `INSERT INTO public.directory_links (tenant_id, provider, object_type, external_id, local_id, display_name)
       SELECT $1, 'okta', 'user', 'okta-' || lpad(g::text, 5, '0'), ('0a4f0000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid, 'User ' || g
         FROM generate_series(1, $2::int) g`, [TENANT, USERS])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 120_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 120_000)

  it('deprovisions a disabled user and sets managers past the first 1,000 links', async () => {
    directory.users = Array.from({ length: USERS }, (_, k) => {
      const i = k + 1
      return {
        externalId: ext(i), displayName: `User ${i}`, email: `dir${i}@example.test`,
        // The last user left the company; user 1099 reports to user 1098.
        active: i !== USERS,
        ...(i === USERS - 1 ? { manager: { externalId: ext(USERS - 2) } } : {}),
      }
    })
    const stats = await runDirectorySync(supabase as any, TENANT, 'okta', { mode: 'full' })
    expect(stats.users_deactivated).toBe(1)
    const { rows: [gone] } = await db.query('SELECT is_active FROM public.user_memberships WHERE tenant_id = $1 AND user_id = $2', [TENANT, uid(USERS)])
    expect(gone.is_active).toBe(false)
    const { rows: [line] } = await db.query('SELECT manager_user_id FROM public.user_memberships WHERE tenant_id = $1 AND user_id = $2', [TENANT, uid(USERS - 1)])
    expect(line.manager_user_id).toBe(uid(USERS - 2))
  }, 180_000)
})
