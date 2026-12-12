/**
 * address.* — suggestions and place details for the Address autocomplete
 * control (forms / task forms: field type `address`; app prompts: kind
 * `address`), from the map connector the SAVED field names.
 *
 * Security model (mirrors lib/services/form-lookup.ts):
 *  - The connector is never chosen by the caller. The request names where
 *    the control is (a task, a reusable form, a public form link, an app
 *    page) and the field; the connector id and countries are read from the
 *    stored definition. Only the designer preview names a connector, and it
 *    needs forms.edit / workflows.edit / apps.manage plus View on that
 *    connector's integration (the people who could wire it into a workflow).
 *  - Authorised like the control's surface: a task the caller can act on
 *    (tasks.complete + assignee / collaborator / team / queue manager); a
 *    reusable form with forms.submit; an app page the caller can open (its
 *    page access); a public form link only when the designer turned on
 *    "Suggestions on public links" for that field (anonymous visitors).
 *  - Tenant scoped: the connector must belong to the caller's workspace, be
 *    a map connector (google_maps / azure_maps) and be enabled.
 *  - Rate limited per user / anonymous visitor (ADDRESS_RATE); query 3–200
 *    characters; 6 s provider timeout; friendly errors (no provider detail)
 *    so the control falls back to a plain text input.
 *  - The key is decrypted on the server only (lib/address/runtime.ts).
 */

import { findFieldDeep } from '@/lib/forms/repeating-section'
import { normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { normalizeAddressConfig, type AddressFieldConfig } from '@/lib/forms/address-field'
import {
  ADDRESS_CONNECTOR_KEYS, ADDRESS_LIMITS, cleanAddressQuery, cleanSessionToken,
  type AddressProvider, type AddressSuggestion, type NormalizedAddress,
} from '@/lib/address/types'
import { decryptSensitiveFields } from '@/lib/secret-fields'
import { hasPerm, isAnonymous, rateSubject, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- stored JSON (forms, apps, connector configs) */

export const ADDRESS_RATE = { max: 60, windowMs: 60_000 } as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export type AddressSource =
  | { kind: 'task'; task_id: string }
  | { kind: 'form'; form_id: string }
  | { kind: 'app'; app: string; page: string; draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null }
  | { kind: 'preview'; connector_id: string }

export interface AddressSuggestInput {
  field_key?: string
  query?: string
  session_token?: string | null
  country?: string | null
}

export interface AddressDetailsInput {
  field_key?: string
  id: string
  session_token?: string | null
  country?: string | null
}

export interface AddressSuggestResult {
  provider: AddressProvider
  suggestions: AddressSuggestion[]
  /** Fewer than 3 characters: nothing was asked. */
  too_short?: boolean
}

/** The settings the request may use: the saved field's (never the request's). */
interface ResolvedField {
  connectorId: string
  countries: string[]
}

/* ── Where the control is ────────────────────────────────────────────── */

function addressFieldIn(fields: TaskFieldDef[], key: unknown): TaskFieldDef | null {
  const k = String(key ?? '')
  if (!NAME_RE.test(k)) return null
  const field = findFieldDeep(fields, k)?.field
  return field && field.type === 'address' ? field : null
}

function resolvedFrom(config: AddressFieldConfig | undefined, what: string): ResolvedField {
  if (!config?.connector_id) throw ServiceError.validation(`${what} has no map connector set up`)
  return { connectorId: config.connector_id, countries: config.countries ?? [] }
}

/** The saved prompt field / Input widget of kind "address" with this name / variable, anywhere in a saved app config. */
export function findAddressPromptField(node: unknown, name: string, depth = 0): any | null {
  if (!node || typeof node !== 'object' || depth > 12) return null
  if (Array.isArray(node)) { for (const n of node) { const f = findAddressPromptField(n, name, depth + 1); if (f) return f } return null }
  const o = node as Record<string, any>
  // A prompt field ({ name, kind: 'address' }) or an Input widget's config ({ variable, kind: 'address' }).
  if (o.kind === 'address' && (o.name === name || o.variable === name) && o.address) return o
  for (const v of Object.values(o)) { const f = findAddressPromptField(v, name, depth + 1); if (f) return f }
  return null
}

async function resolveField(ctx: ServiceContext, db: AnySupabaseClient, source: AddressSource, fieldKey: unknown): Promise<ResolvedField> {
  if (isAnonymous(ctx) && source.kind !== 'form') throw ServiceError.forbidden('This is not available on a public form')
  switch (source.kind) {
    case 'task': {
      const { loadLookupTask } = await import('./form-lookup')
      const task = await loadLookupTask(ctx, db, source.task_id)
      const field = addressFieldIn(normalizeTaskFields(task.metadata?.fields), fieldKey)
      if (!field) throw ServiceError.notFound("The task's form has no address field by that name")
      return resolvedFrom(field.address, 'This address field')
    }
    case 'form': {
      requirePerm(ctx, 'forms.submit')
      if (!UUID_RE.test(source.form_id)) throw ServiceError.notFound('Form not found')
      const { data: form } = await (db as any).from('forms').select('id, fields').eq('id', source.form_id).eq('tenant_id', ctx.tenantId).maybeSingle()
      if (!form) throw ServiceError.notFound('Form not found')
      const field = addressFieldIn(normalizeTaskFields(form.fields), fieldKey)
      if (!field) throw ServiceError.notFound('The form has no address field by that name')
      // Public links: only this link's form, only a field the designer opened to anonymous visitors.
      if (isAnonymous(ctx)) {
        if (ctx.anonymous.formId !== source.form_id) throw ServiceError.notFound('Form not found')
        if (field.address?.public_lookup !== true) throw ServiceError.forbidden('Address suggestions are not available on this public form')
      }
      return resolvedFrom(field.address, 'This address field')
    }
    case 'app': {
      if (ctx.authKind !== 'session') throw ServiceError.forbidden('App prompts act as the signed-in person')
      const name = String(fieldKey ?? '')
      if (!NAME_RE.test(name)) throw ServiceError.validation('Unknown field')
      const { getApp, getPresentedPage } = await import('./apps')
      const preview = { draft: !!source.draft, as_role: source.as_role ?? null }
      // The page as the caller may see it (its access rules apply).
      const page = await getPresentedPage(ctx, source.app, source.page, preview)
      let field = findAddressPromptField((page as any).layout, name)
      if (!field) {
        const app = await getApp(ctx, source.app, { version: preview.draft ? 'draft' : 'published' }).catch(() => null)
        field = app ? findAddressPromptField((app as any).rules, name) : null
      }
      if (!field) throw ServiceError.notFound('This address field is not on the page')
      return resolvedFrom(normalizeAddressConfig(field.address), 'This address field')
    }
    case 'preview': {
      if (!hasPerm(ctx, 'forms.edit') && !hasPerm(ctx, 'workflows.edit') && !hasPerm(ctx, 'apps.manage')) {
        throw ServiceError.forbidden("Forbidden: previewing address suggestions needs the 'forms.edit', 'workflows.edit' or 'apps.manage' permission")
      }
      if (!UUID_RE.test(source.connector_id)) throw ServiceError.validation('Choose a map connector')
      return { connectorId: source.connector_id.toLowerCase(), countries: [] }
    }
    default:
      throw ServiceError.validation('Unknown address source')
  }
}

/* ── The connector ───────────────────────────────────────────────────── */

async function loadConnection(ctx: ServiceContext, db: AnySupabaseClient, connectorId: string, preview: boolean) {
  const { data: row } = await (db as any).from('tenant_connectors')
    .select('id, connector_key, config, is_enabled, integration_id, integration:integrations(id, config, is_active)')
    .eq('id', connectorId)
    .eq('tenant_id', ctx.tenantId)
    .maybeSingle()
  // Another workspace's connector, a deleted one or not a map connector: the same answer.
  if (!row || !Object.prototype.hasOwnProperty.call(ADDRESS_CONNECTOR_KEYS, String(row.connector_key))) {
    throw ServiceError.validation('The address field\'s map connector is not available')
  }
  if (preview) {
    const { requireObjectAccess } = await import('./object-access')
    await requireObjectAccess(ctx, 'integration', row.integration_id ? String(row.integration_id) : null, 'view')
  }
  if (row.is_enabled === false || row.integration?.is_active === false) throw ServiceError.validation('The address field\'s map connector is switched off')
  const { addressConnectionFrom } = await import('@/lib/address/runtime')
  const conn = addressConnectionFrom(String(row.connector_key), decryptSensitiveFields(row.config ?? {}), decryptSensitiveFields(row.integration?.config ?? {}))
  if (!conn) throw ServiceError.validation('The address field\'s map connector has no key')
  return conn
}

async function rateLimited(ctx: ServiceContext) {
  const { rateLimit } = await import('@/lib/rate-limit')
  const hit = await rateLimit(`address:${ctx.tenantId}:${rateSubject(ctx)}`, ADDRESS_RATE)
  if (!hit.ok) throw new ServiceError('rate_limited', 'Too many address searches — wait a moment and try again', { details: { retry_after_ms: hit.retryAfterMs } })
}

function unavailable(error: unknown): never {
  if (error instanceof ServiceError) throw error
  console.warn('[address] provider call failed:', error instanceof Error ? error.message : error)
  throw new ServiceError('internal', 'Address suggestions are not available right now', { status: 502 })
}

/* ── Calls ───────────────────────────────────────────────────────────── */

/** Suggestions for typed text from the field's map connector. */
export async function addressSuggest(ctx: ServiceContext, source: AddressSource, input: AddressSuggestInput): Promise<AddressSuggestResult> {
  const query = cleanAddressQuery(input.query)
  const raw = String(input.query ?? '')
  if (raw.length > ADDRESS_LIMITS.maxQuery) throw ServiceError.validation(`Type at most ${ADDRESS_LIMITS.maxQuery} characters`)
  const db = await serviceRoleClient(ctx)
  const field = await resolveField(ctx, db, source, input.field_key)
  const conn = await loadConnection(ctx, db, field.connectorId, source.kind === 'preview')
  if (query.length < ADDRESS_LIMITS.minQuery) return { provider: conn.provider, suggestions: [], too_short: true }
  await rateLimited(ctx)
  const { addressAutocomplete, effectiveCountries } = await import('@/lib/address/runtime')
  try {
    const suggestions = await addressAutocomplete(conn, { query, sessionToken: cleanSessionToken(input.session_token), countries: effectiveCountries(conn, field.countries, input.country) })
    return { provider: conn.provider, suggestions }
  } catch (e) {
    unavailable(e)
  }
}

/** The normalized address of a suggestion the person picked (ends the session). */
export async function addressDetails(ctx: ServiceContext, source: AddressSource, input: AddressDetailsInput): Promise<{ provider: AddressProvider; address: NormalizedAddress }> {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!id || id.length > 2000) throw ServiceError.validation('Unknown place')
  const db = await serviceRoleClient(ctx)
  const field = await resolveField(ctx, db, source, input.field_key)
  const conn = await loadConnection(ctx, db, field.connectorId, source.kind === 'preview')
  await rateLimited(ctx)
  const { addressDetails: details, effectiveCountries, AddressProviderError } = await import('@/lib/address/runtime')
  try {
    const address = await details(conn, { id, sessionToken: cleanSessionToken(input.session_token), countries: effectiveCountries(conn, field.countries, input.country) })
    return { provider: conn.provider, address }
  } catch (e) {
    if (e instanceof AddressProviderError && e.status === 400 && e.message === 'Unknown place') throw ServiceError.validation('Unknown place')
    unavailable(e)
  }
}

/**
 * The workspace's map connectors for a designer's picker (id, name,
 * provider, enabled) — no config, no credentials. For people who design
 * forms, workflows or apps; restricted integrations they can't view are
 * left out.
 */
export async function listAddressConnectors(ctx: ServiceContext): Promise<Array<{ id: string; name: string; connector_key: string; provider: AddressProvider; is_enabled: boolean }>> {
  if (!hasPerm(ctx, 'forms.edit') && !hasPerm(ctx, 'workflows.edit') && !hasPerm(ctx, 'apps.manage') && !hasPerm(ctx, 'integrations.view')) {
    throw ServiceError.forbidden('Forbidden: listing map connectors needs a designer permission')
  }
  const db = await serviceRoleClient(ctx)
  const { data } = await (db as any).from('tenant_connectors')
    .select('id, display_name, connector_key, is_enabled, integration_id')
    .eq('tenant_id', ctx.tenantId)
    .in('connector_key', Object.keys(ADDRESS_CONNECTOR_KEYS))
    .order('created_at', { ascending: true })
  const { deniedObjectIds } = await import('./object-access')
  const denied = await deniedObjectIds(ctx, 'integration', 'view')
  return ((data ?? []) as any[])
    .filter((r) => !r.integration_id || !denied.has(String(r.integration_id)))
    .map((r) => ({ id: String(r.id), name: String(r.display_name ?? r.connector_key), connector_key: String(r.connector_key), provider: ADDRESS_CONNECTOR_KEYS[String(r.connector_key)], is_enabled: r.is_enabled !== false }))
}

