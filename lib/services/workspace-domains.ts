/**
 * Verified email domains of the workspace (lib/workspace-domains,
 * table public.workspace_domains): claim a domain, publish the TXT record,
 * verify. A verified domain lets the workspace's directory (SCIM, directory
 * sync) add existing accounts of that domain that belong to other
 * workspaces without an invitation (lib/directory-sync/consent.ts).
 *
 * Reads: settings.view. Changes: settings.edit, audited. In the cloud
 * edition free / public mail domains (gmail.com, outlook.com, …) can't be
 * claimed: nobody's organisation owns them. A domain is verified by at most
 * one workspace.
 */
import { isCloud } from '@/lib/deployment'
import { isFreeMailDomain } from '@/lib/licensing/free-mail'
import {
  checkDomainTxt, newVerificationToken, normalizeDomain, txtRecordName, txtRecordValue, type TxtResolver,
} from '@/lib/workspace-domains'
import { requirePerm, ServiceError, type ServiceContext } from './context'
import { audit, dbError, serviceRoleClient } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows are untyped */

export const WORKSPACE_DOMAINS_MAX = 50
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COLUMNS = 'id, domain, verification_token, verified_at, last_checked_at, last_error, created_at'

export interface WorkspaceDomainView {
  id: string
  domain: string
  status: 'pending' | 'verified'
  verified_at: string | null
  last_checked_at: string | null
  last_error: string | null
  created_at: string
  /** The DNS record to publish (name, type, value). */
  record: { type: 'TXT'; name: string; value: string }
}

function view(row: any): WorkspaceDomainView {
  return {
    id: String(row.id),
    domain: String(row.domain),
    status: row.verified_at ? 'verified' : 'pending',
    verified_at: row.verified_at ?? null,
    last_checked_at: row.last_checked_at ?? null,
    last_error: row.last_error ?? null,
    created_at: String(row.created_at),
    record: { type: 'TXT', name: txtRecordName(String(row.domain)), value: txtRecordValue(String(row.verification_token)) },
  }
}

function tableError(error: { code?: string; message?: string }): Error {
  if (/workspace_domains|42P01|PGRST205/i.test(`${error.code ?? ''} ${error.message ?? ''}`)) {
    return new ServiceError('internal', 'Verified domains need database migration 20270203090100', { status: 503 })
  }
  return dbError(error)
}

async function loadDomain(ctx: ServiceContext, db: any, id: string): Promise<any> {
  if (!UUID_RE.test(id)) throw ServiceError.notFound('Domain not found')
  const { data, error } = await db.from('workspace_domains').select(COLUMNS).eq('id', id).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw tableError(error)
  if (!data) throw ServiceError.notFound('Domain not found')
  return data
}

export async function listWorkspaceDomains(ctx: ServiceContext): Promise<WorkspaceDomainView[]> {
  requirePerm(ctx, 'settings.view')
  const db = await serviceRoleClient(ctx) as any
  const { data, error } = await db.from('workspace_domains').select(COLUMNS).eq('tenant_id', ctx.tenantId).order('domain').limit(WORKSPACE_DOMAINS_MAX)
  if (error) throw tableError(error)
  return ((data ?? []) as any[]).map(view)
}

export async function addWorkspaceDomain(ctx: ServiceContext, input: { domain: unknown }): Promise<WorkspaceDomainView> {
  requirePerm(ctx, 'settings.edit')
  const domain = normalizeDomain(input?.domain)
  if (!domain) throw ServiceError.validation('Enter a domain name, e.g. acme.com')
  if (isCloud() && isFreeMailDomain(domain)) throw ServiceError.validation(`${domain} is a public mail domain: no organisation owns it, so it can't be verified`)
  const db = await serviceRoleClient(ctx) as any
  const { count, error: countError } = await db.from('workspace_domains').select('id', { count: 'exact', head: true }).eq('tenant_id', ctx.tenantId)
  if (countError) throw tableError(countError)
  if ((count ?? 0) >= WORKSPACE_DOMAINS_MAX) throw ServiceError.validation(`A workspace can claim at most ${WORKSPACE_DOMAINS_MAX} domains`)
  const { data, error } = await db.from('workspace_domains')
    .insert({ tenant_id: ctx.tenantId, domain, verification_token: newVerificationToken(), created_by: ctx.actorId ?? null })
    .select(COLUMNS).single()
  if (error) {
    if (/23505|duplicate/i.test(`${error.code ?? ''} ${error.message ?? ''}`)) throw ServiceError.conflict(`${domain} is already claimed by this workspace`)
    throw tableError(error)
  }
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'create', summary: `Claimed the email domain ${domain} (verification pending)`, metadata: { domain, domain_id: data.id } })
  return view(data)
}

/** Look the TXT record up now; verified when it carries this workspace's token. */
export async function verifyWorkspaceDomain(ctx: ServiceContext, id: string, deps: { resolveTxt?: TxtResolver } = {}): Promise<WorkspaceDomainView> {
  requirePerm(ctx, 'settings.edit')
  const db = await serviceRoleClient(ctx) as any
  const row = await loadDomain(ctx, db, id)
  if (row.verified_at) return view(row)
  const result = await checkDomainTxt(row.domain, row.verification_token, deps.resolveTxt)
  const now = new Date().toISOString()
  if (!result.ok) {
    const { data } = await db.from('workspace_domains').update({ last_checked_at: now, last_error: result.error }).eq('id', row.id).eq('tenant_id', ctx.tenantId).select(COLUMNS).maybeSingle()
    return view(data ?? { ...row, last_checked_at: now, last_error: result.error })
  }
  const { data, error } = await db.from('workspace_domains').update({ verified_at: now, last_checked_at: now, last_error: null })
    .eq('id', row.id).eq('tenant_id', ctx.tenantId).select(COLUMNS).maybeSingle()
  if (error) {
    if (/23505|duplicate/i.test(`${error.code ?? ''} ${error.message ?? ''}`)) throw ServiceError.conflict(`${row.domain} is verified by another workspace`)
    throw tableError(error)
  }
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'update', summary: `Verified the email domain ${row.domain} (DNS TXT)`, metadata: { domain: row.domain, domain_id: row.id } })
  return view(data ?? { ...row, verified_at: now })
}

export async function removeWorkspaceDomain(ctx: ServiceContext, id: string): Promise<{ removed: true; id: string }> {
  requirePerm(ctx, 'settings.edit')
  const db = await serviceRoleClient(ctx) as any
  const row = await loadDomain(ctx, db, id)
  const { error } = await db.from('workspace_domains').delete().eq('id', row.id).eq('tenant_id', ctx.tenantId)
  if (error) throw tableError(error)
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'delete', summary: `Removed the email domain ${row.domain}`, metadata: { domain: row.domain, domain_id: row.id, was_verified: Boolean(row.verified_at) } })
  return { removed: true, id: row.id }
}
