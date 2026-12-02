/**
 * The Agent reusing a package name against a LOCAL database, through the real
 * package services: an Agent-built solution is packaged and self-installed;
 * while its items exist the package is live (the Agent asks Add / Replace /
 * New package); "Replace package" deletes the old authored package and its
 * versions (deletePackage) and makes a new one — the old installed copy and
 * the old items stay; after the solution is uninstalled (its items deleted)
 * the package is effectively deleted and the next build reuses the name
 * without asking.
 *
 * Runs only when EVENT_STREAM_DB_URL is set, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/agent-package-replace-db.test.ts
 */
import { generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))

import { buildPackageVersion, createPackage, deletePackage, getPackage, listPackages, updatePackage } from '@/lib/services/packages'
import { listPackageItems } from '@/lib/services/package-items'
import { installPackage, uninstallPackage } from '@/lib/services/package-installs'
import { createDataTable } from '@/lib/services/data-tables'
import { createForm } from '@/lib/services/forms'
import { checkPackageOption, packageItems } from '@/lib/assistants/tools/solution-package'
import type { ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.LOCKDOWN_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.LOCKDOWN_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'
const T = 'e7c0f100-0000-4000-8000-0000000009e1'
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const NAME = 'Expense claims'
const ACCESS = { manage: true, install: true, share: false }

describe.skipIf(!DB_URL)('replacing an authored package (local database)', () => {
  const db = new Client({ connectionString: DB_URL })
  const admin = createClient(API_URL, SERVICE_KEY, opts)
  const ctx = (permissions: string[] | null = null): ServiceContext => ({ supabase: admin, tenantId: T, actorId: null, permissions: permissions ? new Set(permissions) : null, authKind: 'api_key', source: 'api' }) as any
  const prev = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, signing: process.env.PACKAGE_SIGNING_KEY }
  const calls: string[] = []
  const call = async (name: string, args: any) => {
    calls.push(name)
    const c = ctx()
    try {
      switch (name) {
        case 'packages_list': return await listPackages(c, { limit: 100, offset: 0 })
        case 'packages_get': return await getPackage(c, args.package_id)
        case 'packages_items_list': return await listPackageItems(c, args.package_id)
        case 'packages_delete': return await deletePackage(c, args.package_id)
        case 'packages_create': return await createPackage(c, args)
        case 'packages_update': { const { package_id, ...rest } = args; return await updatePackage(c, package_id, rest) }
        case 'packages_build': { const { package_id, ...rest } = args; return await buildPackageVersion(c, package_id, rest) }
        case 'packages_install': return await installPackage(c, { ...args, source: 'mcp' })
        default: return { error: `unexpected ${name}` }
      }
    } catch (error) { return { error: (error as Error).message } }
  }
  const count = async (sql: string, params: unknown[] = [T]) => (await db.query(sql, params)).rows[0].n as number

  async function cleanup() {
    for (const table of ['package_installs', 'packages', 'workflow_runs', 'workflows', 'workflow_versions', 'forms', 'reports', 'decision_tables', 'custom_tables', 'object_audit_log', 'github_sync_asset_map', 'package_events', 'deletion_queue']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [T]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.tenants WHERE id = $1', [T])
  }
  async function build(prefix: string) {
    const c = ctx()
    const table = await createDataTable(c, { name: `${prefix} Claims`, columns: [{ name: 'Amount', type: 'number' }] as any })
    const form = await createForm(c, { name: `${prefix} Claim form`, fields: [{ key: 'amount', label: 'Amount (USD)', type: 'number' }] } as any)
    return [{ kind: 'data_table', id: table.id, name: 'table' }, { kind: 'form', id: form.id, name: 'form' }]
  }

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = API_URL
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY
    process.env.PACKAGE_SIGNING_KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    await db.connect()
    await cleanup()
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Package replace', 'package-replace-test')`, [T])
  }, 60_000)

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end()
    process.env.NEXT_PUBLIC_SUPABASE_URL = prev.url
    process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key
    process.env.PACKAGE_SIGNING_KEY = prev.signing
  })

  let first: Awaited<ReturnType<typeof packageItems>>
  let firstItems: Array<{ kind: string; id: string }> = []

  it('a live package (its items exist): remaining says so and the Agent asks Add / Replace / New package', async () => {
    firstItems = await build('V1')
    first = await packageItems(firstItems, { name: NAME }, { call, access: ACCESS })
    expect(first).toMatchObject({ status: 'packaged', installed: true, package: { version: '1.0.0' } })
    const listed: any = await listPackageItems(ctx(), first.package!.id)
    expect(listed.remaining).toEqual({ own_items: 2, own_items_existing: 2, version_items: 2, version_items_existing: 2, effectively_deleted: false })
    await expect(checkPackageOption({ name: NAME }, call)).rejects.toThrow(/Packages → Authored here[\s\S]*Replace package Expense claims/)
  }, 60_000)

  it('"Replace package": the old authored package and its versions are deleted, a new one is made; the old install and items stay', async () => {
    const oldId = first.package!.id
    const oldInstall = first.install_id!
    const target = await checkPackageOption({ name: NAME, replace: oldId }, call)
    expect(target).toMatchObject({ mode: 'replace', stale: false, existing: { id: oldId, name: NAME, latest_version: '1.0.0' } })
    const items = await build('V2')
    calls.length = 0
    const r = await packageItems(items, { name: NAME, replace: oldId }, { call, access: ACCESS })
    expect(r).toMatchObject({ status: 'packaged', replaced: { id: oldId, name: NAME, version: '1.0.0' }, package: { version: '1.0.0' } })
    expect(calls).toEqual(['packages_get', 'packages_delete', 'packages_create', 'packages_build', 'packages_install'])
    expect(r.package!.id).not.toBe(oldId)
    expect(await count('SELECT count(*)::int AS n FROM public.packages WHERE tenant_id = $1 AND id = $2', [T, oldId])).toBe(0)
    expect(await count('SELECT count(*)::int AS n FROM public.package_versions WHERE tenant_id = $1 AND package_id = $2', [T, oldId])).toBe(0)
    // Installed copy of the old package and its items: untouched.
    expect(await count('SELECT count(*)::int AS n FROM public.package_installs WHERE tenant_id = $1 AND id = $2', [T, oldInstall])).toBe(1)
    expect(await count('SELECT count(*)::int AS n FROM public.forms WHERE tenant_id = $1 AND id = $2', [T, firstItems[1].id])).toBe(1)
    expect(await count('SELECT count(*)::int AS n FROM public.custom_tables WHERE tenant_id = $1 AND id = $2', [T, firstItems[0].id])).toBe(1)
    first = r
  }, 60_000)

  it('replacing needs packages.manage (deletePackage refuses without it)', async () => {
    await expect(deletePackage(ctx(['packages.view']), first.package!.id)).rejects.toThrow(/packages\.manage/)
    expect(await count('SELECT count(*)::int AS n FROM public.packages WHERE tenant_id = $1 AND id = $2', [T, first.package!.id])).toBe(1)
  })

  it('uninstalled and its items deleted: effectively deleted — the next build reuses the name without asking', async () => {
    const done: any = await uninstallPackage(ctx(), first.install_id!, { delete_data: true })
    expect(done.errors).toEqual([])
    const listed: any = await listPackageItems(ctx(), first.package!.id)
    expect(listed.install).toBeNull()
    expect(listed.remaining).toMatchObject({ own_items: 2, own_items_existing: 0, version_items_existing: 0, effectively_deleted: true })
    const target = await checkPackageOption({ name: NAME }, call)
    expect(target).toMatchObject({ mode: 'replace', stale: true, existing: { id: first.package!.id } })
    const r = await packageItems(await build('V3'), { name: NAME, replace: target.existing!.id }, { call, access: ACCESS })
    expect(r).toMatchObject({ status: 'packaged', replaced: { id: first.package!.id } })
    expect(await count('SELECT count(*)::int AS n FROM public.packages WHERE tenant_id = $1 AND name = $2', [T, NAME])).toBe(1)
  }, 60_000)
})
