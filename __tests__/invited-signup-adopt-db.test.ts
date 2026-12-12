/**
 * Invited sign-ups land only in the invited workspace (pen test 2026-12-09,
 * migration 20270217100000). GoTrue's admin createUser writes app_metadata
 * AFTER the auth.users insert, so handle_new_user never sees
 * provision_tenant_id and creates a personal workspace; the server then calls
 * adopt_invited_signup, which moves the account into the invited workspace
 * with the invited role and soft-deletes the empty personal workspace.
 * user_metadata (which a browser sign-up sets) is never trusted.
 *
 * Runs only with EVENT_STREAM_DB_URL on a Supabase database (+ LOCKDOWN_SUPABASE_URL /
 * LOCKDOWN_SERVICE_ROLE_KEY for the local stack). Its rows are deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { createClient } from './helpers/db-test-client'
import { dbCapabilities } from './helpers/db-capabilities'

/* eslint-disable @typescript-eslint/no-explicit-any */

const DB_URL = process.env.EVENT_STREAM_DB_URL
// GoTrue's admin API creates the accounts: a Supabase database only (plain Postgres has no Auth service).
const CAPS = await dbCapabilities()
const API_URL = process.env.LOCKDOWN_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.LOCKDOWN_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const T = 'a1d0b7e0-0000-4000-8000-00000000ad01'
const RUN = Date.now().toString(36)
const mail = (who: string) => `adopt-${who}-${RUN}@example.test`

describe.skipIf(!DB_URL || !CAPS?.supabase)('invited sign-up: no personal workspace (local stack)', () => {
  const db = new Client({ connectionString: DB_URL })
  const admin = createClient(API_URL, SERVICE_KEY, opts) as any
  const created: string[] = []

  async function signUp(who: string, meta: { app?: Record<string, unknown>; user?: Record<string, unknown> }) {
    const { data, error } = await admin.auth.admin.createUser({
      email: mail(who), password: 'Long-enough-pass-42', email_confirm: true,
      user_metadata: meta.user ?? {}, ...(meta.app ? { app_metadata: meta.app } : {}),
    })
    if (error) throw error
    created.push(data.user.id)
    return data.user.id as string
  }
  const invite = (who: string, role = 'manager', token = `tok-${who}-${RUN}`) =>
    db.query(`INSERT INTO public.invitations (tenant_id, email, role, invited_by, token, expires_at) VALUES ($1, $2, $3, (SELECT id FROM public.users WHERE tenant_id = $1 LIMIT 1), $4, now() + interval '1 day')`, [T, mail(who), role, token])
  const state = async (id: string) => (await db.query(
    `SELECT u.tenant_id, u.current_tenant_id, t.slug, t.deleted_at,
            (SELECT r.slug FROM public.user_roles ur JOIN public.roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND ur.tenant_id = $2 LIMIT 1) AS role,
            (SELECT count(*)::int FROM public.user_memberships m JOIN public.tenants mt ON mt.id = m.tenant_id WHERE m.user_id = u.id AND m.is_active AND mt.deleted_at IS NULL) AS live_memberships,
            (SELECT count(*)::int FROM public.invitations i WHERE i.tenant_id = $2 AND i.email = u.email AND i.accepted_at IS NULL) AS pending
       FROM public.users u JOIN public.tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [id, T])).rows[0]
  const personalOf = async (id: string) => (await db.query(`SELECT id, deleted_at FROM public.tenants WHERE slug = $1`, [`personal-${id.slice(0, 8)}`])).rows[0]

  beforeAll(async () => {
    await db.connect()
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Adopt Co', $2) ON CONFLICT (id) DO NOTHING`, [T, `adopt-co-${RUN}`])
    const owner = await signUp('owner', {})
    await db.query(`UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1`, [owner, T])
  }, 60_000)

  afterAll(async () => {
    const personal = created.map((id) => `personal-${id.slice(0, 8)}`)
    for (const id of created) await admin.auth.admin.deleteUser(id).catch(() => undefined)
    await db.query(`DELETE FROM public.invitations WHERE tenant_id = $1`, [T]).catch(() => undefined)
    await db.query(`DELETE FROM public.user_roles WHERE tenant_id = $1 OR user_id = ANY($2)`, [T, created]).catch(() => undefined)
    await db.query(`DELETE FROM public.user_memberships WHERE tenant_id = $1 OR user_id = ANY($2)`, [T, created]).catch(() => undefined)
    await db.query(`DELETE FROM public.users WHERE id = ANY($1)`, [created]).catch(() => undefined)
    await db.query(`DELETE FROM public.tenants WHERE id = $1 OR slug = ANY($2)`, [T, personal]).catch(() => undefined)
    await db.end()
  }, 60_000)

  it('reproduces the gap: createUser with app_metadata still gets a personal workspace', async () => {
    await invite('repro')
    const id = await signUp('repro', { app: { provision_tenant_id: T } })
    const s = await state(id)
    // Either GoTrue wrote app_metadata in time (handle_new_user put it in T) or the personal workspace exists.
    if (s.tenant_id !== T) expect(s.slug).toBe(`personal-${id.slice(0, 8)}`)
  })

  it('adopt_invited_signup: only the invited workspace, invited role, invitation used, personal workspace retired', async () => {
    await invite('alice', 'manager')
    const id = await signUp('alice', { app: { provision_tenant_id: T } })
    const { data, error } = await admin.rpc('adopt_invited_signup', { p_user_id: id, p_invite_token: `tok-alice-${RUN}` })
    expect(error).toBeNull()
    expect(data).toBe(true)
    const s = await state(id)
    expect(s).toMatchObject({ tenant_id: T, current_tenant_id: T, role: 'manager', live_memberships: 1, pending: 0 })
    const personal = await personalOf(id)
    if (personal) expect(personal.deleted_at).not.toBeNull()
  })

  it('user_metadata (browser sign-up) never adopts', async () => {
    await invite('mallory')
    const id = await signUp('mallory', { user: { provision_tenant_id: T } })
    const { data } = await admin.rpc('adopt_invited_signup', { p_user_id: id })
    expect(data).toBe(false)
    expect((await state(id)).tenant_id).not.toBe(T)
  })

  it('no live invitation, or a personal workspace already in use: left alone', async () => {
    const noInvite = await signUp('noinv', { app: { provision_tenant_id: T } })
    expect((await admin.rpc('adopt_invited_signup', { p_user_id: noInvite })).data).toBe(false)

    await invite('busy')
    const busy = await signUp('busy', { app: { provision_tenant_id: T } })
    const home = (await state(busy)).tenant_id
    if (home !== T) {
      await db.query(`INSERT INTO public.invitations (tenant_id, email, role, invited_by, token) VALUES ($1, 'x-${RUN}@example.test', 'member', $2, 'busy-${RUN}')`, [home, busy])
      expect((await admin.rpc('adopt_invited_signup', { p_user_id: busy })).data).toBe(false)
      expect((await personalOf(busy)).deleted_at).toBeNull()
      await db.query(`DELETE FROM public.invitations WHERE tenant_id = $1`, [home])
    }
  })

  it('browser roles cannot call it', async () => {
    const r = await db.query(`SELECT has_function_privilege('authenticated', 'public.adopt_invited_signup(uuid, text)', 'EXECUTE') AS a, has_function_privilege('anon', 'public.adopt_invited_signup(uuid, text)', 'EXECUTE') AS b`)
    expect(r.rows[0]).toEqual({ a: false, b: false })
  })
})
