/**
 * Workspace email domains (table public.workspace_domains, migration
 * 20270203090100): a workspace claims a domain, publishes a DNS TXT record,
 * and once it matches the domain is verified — by that workspace only.
 *
 * What a verified domain does: the workspace's directory (SCIM, directory
 * sync) may add an existing account of that domain that belongs to another
 * workspace straight away; otherwise the person gets an invitation they must
 * accept (lib/directory-sync/consent.ts).
 *
 *   TXT  _usertasks-verification.<domain>  "usertasks-verification=<token>"
 *
 * Service-role reads and writes (no RLS policies on the table). No dynamic
 * imports: used from lib/services.
 */
import { randomBytes } from 'node:crypto'
import { promises as dns } from 'node:dns'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows are untyped */

export const DOMAIN_TXT_PREFIX = '_usertasks-verification'
export const DOMAIN_TXT_VALUE_PREFIX = 'usertasks-verification='
const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** `Example.COM` / `@example.com` / ` example.com. ` → `example.com`; null when it isn't a domain name. */
export function normalizeDomain(raw: unknown): string | null {
  const d = String(raw ?? '').trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '')
  return DOMAIN_RE.test(d) ? d : null
}

/** The domain of an email address, normalised, or null. */
export function domainOfEmail(email: string | null | undefined): string | null {
  const at = String(email ?? '').lastIndexOf('@')
  return at > 0 ? normalizeDomain(String(email).slice(at + 1)) : null
}

export function newVerificationToken(): string {
  return randomBytes(18).toString('base64url')
}

export function txtRecordName(domain: string): string {
  return `${DOMAIN_TXT_PREFIX}.${domain}`
}

export function txtRecordValue(token: string): string {
  return `${DOMAIN_TXT_VALUE_PREFIX}${token}`
}

export type TxtResolver = (name: string) => Promise<string[][]>

/** Does the domain publish this token? Resolver errors (no record, NXDOMAIN, timeout) are reported, not thrown. */
export async function checkDomainTxt(domain: string, token: string, resolve: TxtResolver = (name) => dns.resolveTxt(name)): Promise<{ ok: true } | { ok: false; error: string }> {
  let records: string[][]
  try {
    records = await Promise.race([
      resolve(txtRecordName(domain)),
      new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' })), 5_000)),
    ])
  } catch (error) {
    const code = String((error as { code?: string })?.code ?? '')
    return { ok: false, error: code === 'ENOTFOUND' || code === 'ENODATA' ? `No TXT record at ${txtRecordName(domain)} yet` : `DNS lookup failed (${code || (error as Error)?.message || 'error'})` }
  }
  const expected = txtRecordValue(token)
  const found = records.some((chunks) => chunks.join('').trim() === expected)
  return found ? { ok: true } : { ok: false, error: `The TXT record at ${txtRecordName(domain)} does not contain ${expected}` }
}

/** Has workspace `tenantId` verified the domain of `email`? */
export async function isEmailDomainVerifiedBy(db: any, tenantId: string, email: string | null | undefined): Promise<boolean> {
  const domain = domainOfEmail(email)
  if (!domain) return false
  const { data } = await db.from('workspace_domains').select('id').eq('tenant_id', tenantId).eq('domain', domain).not('verified_at', 'is', null).limit(1)
  return Array.isArray(data) && data.length > 0
}
