/**
 * Connectors: built-in templates (lib/connectors/registry) instantiated per
 * tenant as a tenant_connectors row + a backing integration + generated
 * references. Shared by /api/v1/connectors, the MCP connectors_* tools and
 * the connector server actions.
 *
 * Credentials are write-only: stored encrypted (encryptSensitiveFields) and
 * returned masked ('__SECRET__'). Updates accept the sentinel to keep a value.
 * The GitHub-sync connection row is managed by /github-sync and hidden here.
 * Connectors are a config-as-code / GitHub-sync asset ('connectors' section:
 * non-secret config only, see applyConnectorManifest); their backing
 * integration and references are generated and never synced on their own.
 */

import { hasExtensions } from '@/lib/extensions/registry'
import { usableExtensionIds } from '@/lib/extensions/state'
import { CONNECTOR_CATALOG, connectorCatalogWith, getConnectorDefinition, type ConnectorCategory, type ConnectorDefinition } from '@/lib/connectors/registry'
import { credentialStatus, getMissingConnectorFields, validateConnectorFieldFormats, validateConnectorFields } from '@/lib/connectors/form-state'
import { runConnectorPreflight } from '@/lib/connectors/preflight'
import { buildConnectorTestResult } from '@/lib/connectors/test-diagnostics'
import { resolveConnectorProbeUrl, runConnectorProbe } from '@/lib/connectors/test-probes'
import { GITHUB_CONNECTOR_KEY } from '@/lib/github-sync/connection'
import { providerForConnectorKey } from '@/lib/directory-sync/connection'
import { decryptSensitiveFields, encryptSensitiveFields } from '@/lib/secret-fields'
import { CONNECTOR_COLUMNS, withConnectorCredentials } from '@/lib/connectors/secrets'
import { requirePerm, ServiceError, type ServiceContext } from './context'
import { deniedObjectIds, requireObjectAccess, type ObjectCapability, applyIdFilter } from './object-access'
import { applyPage, audit, dbError, maskSecrets, resolveSecretPlaceholders, SECRET_PLACEHOLDER, serviceRoleClient, syncChange, type Page } from './_shared'
import { normalizeReferenceInput, normalizeReferenceOutput } from './references'
import { normalizeResponseSchema, schemaFromOutputs } from '@/lib/response-schema'
import { connectorTemplateVars } from '@/lib/connectors/template-vars'
import { templateHash } from '@/lib/connectors/reference-upgrade'
import { presentIntegration } from './integrations'

/* eslint-disable @typescript-eslint/no-explicit-any -- connector config/credentials are free-form JSON */

type Values = Record<string, any>

const DATABASE_CONNECTOR_KEYS = ['postgres', 'mssql', 'mysql', 'oracle', 'snowflake', 'mongodb']

export async function listConnectorCatalog(ctx: ServiceContext, filters: { category?: ConnectorCategory } = {}) {
  requirePerm(ctx, 'integrations.view')
  // Built-in connectors plus those of the extensions this workspace may use.
  const catalog = hasExtensions() ? connectorCatalogWith(await usableExtensionIds(ctx.tenantId)) : CONNECTOR_CATALOG
  const connectors = catalog
    .filter((connector) => !filters.category || connector.category === filters.category)
    .map((connector) => ({
      key: connector.key,
      name: connector.name,
      description: connector.description,
      category: connector.category,
      docs_url: connector.docsUrl ?? null,
      fields: connector.fields,
      credential_fields: connector.credentialFields,
      reference_template_count: connector.referenceTemplates.length,
      // Keys for reference_mode 'selected' on create.
      reference_templates: connector.referenceTemplates.map((template) => ({ key: template.key, name: template.name, method: template.method, ...(template.risk ? { risk: template.risk } : {}) })),
    }))
  return { connectors, count: connectors.length }
}

function requireDefinition(key: string): ConnectorDefinition {
  const definition = getConnectorDefinition(key)
  if (!definition) throw ServiceError.validation(`Unknown connector: ${key}`)
  return definition
}

/** Throws a 400 when required fields are missing or malformed. */
function validateValues(definition: ConnectorDefinition, config: Values, credentials: Values) {
  try {
    validateConnectorFields(definition.credentialFields, credentials, 'credentials')
    validateConnectorFields(definition.fields, config, 'configuration fields')
    validateConnectorFieldFormats(definition.credentialFields, credentials, 'credentials')
    validateConnectorFieldFormats(definition.fields, config, 'configuration fields')
  } catch (error: any) {
    throw ServiceError.validation(error?.message ?? 'Connector validation failed')
  }
}

/**
 * Deep copy without any '__SECRET__' sentinel (keys removed, array items
 * dropped): the masked placeholder is never a value. resolveSecretPlaceholders
 * already drops sentinels with no stored counterpart; this also catches one
 * that reached a create, or a stored value that is itself the sentinel.
 */
export function stripSecretPlaceholders<T>(value: T, depth = 0): T {
  if (depth > 32 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.filter((item) => item !== SECRET_PLACEHOLDER).map((item) => stripSecretPlaceholders(item, depth + 1)) as T
  const out: Values = {}
  for (const [key, child] of Object.entries(value as Values)) {
    if (child === SECRET_PLACEHOLDER) continue
    out[key] = stripSecretPlaceholders(child, depth + 1)
  }
  return out as T
}

/** The backing integration's config for these values (every connector; never carries the '__SECRET__' sentinel). */
export function integrationConfigFor(definition: ConnectorDefinition, config: Values, credentials: Values) {
  config = stripSecretPlaceholders(config)
  credentials = stripSecretPlaceholders(credentials)
  let built: ReturnType<ConnectorDefinition['buildIntegrationConfig']>
  try {
    built = definition.buildIntegrationConfig(config, credentials)
  } catch (error: any) {
    // A definition that rejects a malformed setting (e.g. Baseten's deployment URL) is a 400, not a 500.
    throw ServiceError.validation(error?.message ?? 'Connector configuration is invalid')
  }
  // Non-secret settings (account ids, API versions …) the reference templates use as {{placeholders}}.
  return stripSecretPlaceholders({ ...built, headers: { ...(built.headers ?? {}) }, template_vars: connectorTemplateVars(definition, config, credentials) })
}

/**
 * Which catalogue operations become references: every one (default), none
 * ("Start empty" — build custom references instead) or the selected keys.
 */
export function selectTemplates(definition: ConnectorDefinition, keys?: string[] | null) {
  if (!keys) return definition.referenceTemplates
  const wanted = new Set(keys.map(String))
  return definition.referenceTemplates.filter((template) => wanted.has(template.key))
}

function referenceRowsFor(definition: ConnectorDefinition, ctx: ServiceContext, integrationId: string, label: string, keys?: string[] | null) {
  return selectTemplates(definition, keys).map((template) => ({
    integration_id: integrationId,
    tenant_id: ctx.tenantId,
    name: `${label}: ${template.name}`,
    description: template.description,
    inputs: template.inputs.map((input) => normalizeReferenceInput({ ...input, default_value: input.defaultValue ?? '' })),
    outputs: template.outputs.map((output) => normalizeReferenceOutput(output)),
    request_config: {
      method: template.method,
      path_template: template.pathTemplate,
      body_template: template.bodyTemplate ?? '',
      headers: template.headers ?? {},
      // Unquoted {{x}} in JSON bodies follows the input's declared type.
      typed_placeholders: true,
      // Untouched generated references follow later template fixes (lib/connectors/reference-upgrade).
      connector_template: { key: template.key, hash: templateHash(template) },
      ...(template.baseUrl ? { base_url: template.baseUrl } : {}),
      // read / write / destructive: agents and MCP gate destructive calls (lib/connectors/reference-risk).
      ...(template.risk ? { risk: template.risk } : {}),
      // The catalogue's declared outputs are the response's top-level fields.
      ...(template.outputs.length ? { response_schema: { version: 1, source: 'connector', root: schemaFromOutputs(template.outputs.map((output) => ({ ...output, path: output.name }))) } } : {}),
    },
  }))
}

/**
 * Raw (still encrypted) connector row owned by the tenant. A connector is
 * governed by its backing integration's object grants (lib/services/object-access).
 */
async function loadOwned(ctx: ServiceContext, connectorId: string, capability: ObjectCapability = 'view') {
  const { data: row, error } = await ctx.supabase.from('tenant_connectors')
    .select(`${CONNECTOR_COLUMNS}, integration:integrations(id, name, type, config, is_active, last_test_status, last_tested_at, last_test_message)`)
    .eq('id', connectorId)
    .eq('tenant_id', ctx.tenantId)
    .maybeSingle()
  if (error) throw dbError(error)
  if (!row || (row as any).connector_key === GITHUB_CONNECTOR_KEY) throw ServiceError.notFound('Connector not found')
  // Credentials are not granted to end users: loaded for this RLS-checked row with the service role.
  const [data] = await withConnectorCredentials(ctx.tenantId, [row as any], () => serviceRoleClient(ctx))
  try {
    await requireObjectAccess(ctx, 'integration', data.integration_id ? String(data.integration_id) : null, capability)
  } catch (e) {
    if (e instanceof ServiceError && e.code === 'not_found') throw ServiceError.notFound('Connector not found')
    throw e
  }
  return data as any
}

/**
 * loadOwned for a write that needs no catalogue definition (enable/disable,
 * delete). Directory connectors (LDAP bind login, Entra, Okta, Google, SCIM)
 * belong to directory sync (settings.edit, lib/services/directory-sync), not
 * to integrations.* — the database refuses end-user writes to them too
 * (migration 20270202100000).
 */
async function loadOwnedForWrite(ctx: ServiceContext, connectorId: string, capability: ObjectCapability = 'edit') {
  const connector = await loadOwned(ctx, connectorId, capability)
  if (providerForConnectorKey(String(connector.connector_key))) {
    throw ServiceError.forbidden('Directory connectors are managed in Settings > SSO & directory, not as integrations')
  }
  return connector
}

/** Connector row for responses: config/credentials masked, never decrypted. */
function presentConnector(row: any) {
  return {
    id: row.id,
    connector_key: row.connector_key,
    display_name: row.display_name,
    integration_id: row.integration_id ?? null,
    config: maskSecrets(row.config ?? {}),
    credentials: maskSecrets(row.credentials ?? {}),
    // Which credential fields hold a value (stored secrets are masked above):
    // lets agents and API clients see that e.g. an optional webhook secret is
    // not set, and set it alone with connectors_update (merge).
    credential_status: credentialStatus(getConnectorDefinition(row.connector_key)?.credentialFields ?? [], row.credentials ?? {}),
    is_enabled: row.is_enabled,
    last_test_status: row.last_test_status ?? null,
    last_tested_at: row.last_tested_at ?? null,
    last_test_message: row.last_test_message ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  }
}

export async function listConnectors(ctx: ServiceContext, filters: { enabled?: boolean; connectorKey?: string }, page: Page) {
  requirePerm(ctx, 'integrations.view')
  let query = ctx.supabase.from('tenant_connectors')
    .select(CONNECTOR_COLUMNS, { count: 'exact' })
    .eq('tenant_id', ctx.tenantId)
    .neq('connector_key', GITHUB_CONNECTOR_KEY)
    .order('created_at', { ascending: false })
  if (filters.enabled !== undefined) query = query.eq('is_enabled', filters.enabled)
  if (filters.connectorKey) query = query.eq('connector_key', filters.connectorKey)
  // Security trimming: connectors of restricted integrations the caller has no grant on.
  const denied = await deniedObjectIds(ctx, 'integration', 'view')
  query = applyIdFilter(query, denied, 'integration_id')
  const { data, count, error } = await applyPage(query, page)
  if (error) throw dbError(error)
  const rows = await withConnectorCredentials(ctx.tenantId, (data ?? []) as any[], () => serviceRoleClient(ctx))
  return { connectors: rows.map(presentConnector), total: count ?? rows.length }
}

/** Connector with its template, backing integration (masked) and generated references. */
export async function getConnector(ctx: ServiceContext, connectorId: string) {
  requirePerm(ctx, 'integrations.view')
  const connector = await loadOwned(ctx, connectorId)
  const definition = getConnectorDefinition(connector.connector_key)
  const { data: references } = connector.integration_id
    ? await ctx.supabase.from('integration_references')
      .select('id, name, description, request_config, inputs, outputs')
      .eq('integration_id', connector.integration_id)
      .eq('tenant_id', ctx.tenantId)
      .order('name')
    : { data: [] }

  return {
    connector: presentConnector(connector),
    connector_template: definition ? {
      key: definition.key,
      name: definition.name,
      description: definition.description,
      docs_url: definition.docsUrl ?? null,
      fields: definition.fields,
      credential_fields: definition.credentialFields,
      recommended_permissions: definition.recommendedPermissions ?? null,
    } : null,
    integration: connector.integration ? presentIntegration(connector.integration) : null,
    references: (references ?? []).map((ref: any) => ({ ...ref, request_config: maskSecrets(ref.request_config ?? {}) })),
  }
}

export interface ConnectorCreateInput {
  connector_key: string
  display_name?: string
  config?: Values
  credentials?: Values
  /**
   * 'all' (default) generates every catalogue operation; 'none' starts empty
   * (custom references only); 'selected' generates `reference_template_keys`.
   */
  reference_mode?: 'all' | 'none' | 'selected'
  reference_template_keys?: string[]
}

/** Template keys to generate for a create request (null = all). */
export function templateKeysFor(definition: ConnectorDefinition, input: Pick<ConnectorCreateInput, 'reference_mode' | 'reference_template_keys'>): string[] | null {
  if (input.reference_mode === 'none') return []
  if (input.reference_mode === 'selected' || (input.reference_template_keys && !input.reference_mode)) {
    const keys = (input.reference_template_keys ?? []).map(String)
    const known = new Set(definition.referenceTemplates.map((t) => t.key))
    const unknown = keys.filter((key) => !known.has(key))
    if (unknown.length) throw ServiceError.validation(`Unknown ${definition.name} operation${unknown.length === 1 ? '' : 's'}: ${unknown.slice(0, 5).join(', ')}`)
    return keys
  }
  return null
}

/**
 * Insert the backing integration, the tenant connector and its templated
 * references (all rolled back on failure). `enabled` = false creates both
 * the connector and its integration switched off.
 */
async function insertConnector(
  ctx: ServiceContext,
  definition: ConnectorDefinition,
  label: string,
  config: Values,
  credentials: Values,
  enabled: boolean,
  templateKeys?: string[] | null,
) {
  const { data: integration, error: intError } = await ctx.supabase.from('integrations').insert({
    tenant_id: ctx.tenantId,
    name: `${label} (Connector)`,
    type: definition.key,
    // Encrypt credential fields (tokens, passwords, keys) at rest
    config: encryptSensitiveFields(integrationConfigFor(definition, config, credentials)),
    is_active: enabled,
    tags: [definition.key.replace(/_/g, '-')],
    created_by: ctx.actorId,
  }).select('id, name, type').single()
  if (intError || !integration) throw dbError(intError, 'Failed to create integration')

  try {
    const { data: connector, error: connError } = await ctx.supabase.from('tenant_connectors').insert({
      tenant_id: ctx.tenantId,
      connector_key: definition.key,
      display_name: label,
      config: encryptSensitiveFields(config),
      credentials: encryptSensitiveFields(credentials),
      integration_id: integration.id,
      is_enabled: enabled,
      created_by: ctx.actorId,
    }).select('id').single()
    if (connError || !connector) throw dbError(connError, 'Failed to create connector')

    const rows = referenceRowsFor(definition, ctx, integration.id, label, templateKeys)
    let references: Array<{ id: string; name: string }> = []
    if (rows.length > 0) {
      const { data: inserted, error: refError } = await ctx.supabase.from('integration_references').insert(rows).select('id, name')
      if (refError) throw dbError(refError)
      references = (inserted ?? []) as Array<{ id: string; name: string }>
    }
    return { connectorId: connector.id as string, integration: integration as { id: string; name: string; type: string }, references }
  } catch (error) {
    await ctx.supabase.from('tenant_connectors').delete().eq('integration_id', integration.id).eq('tenant_id', ctx.tenantId)
    await ctx.supabase.from('integration_references').delete().eq('integration_id', integration.id).eq('tenant_id', ctx.tenantId)
    await ctx.supabase.from('integrations').delete().eq('id', integration.id).eq('tenant_id', ctx.tenantId)
    throw error
  }
}

/** Enable a connector: backing integration + tenant connector + templated references (rolled back on failure). */
export async function createConnector(ctx: ServiceContext, input: ConnectorCreateInput) {
  requirePerm(ctx, 'integrations.create')
  const definition = requireDefinition(input.connector_key)
  // Tolerate round-tripped, already-encrypted values from edit UIs; a
  // '__SECRET__' sentinel (e.g. a config copied from a masked connectors_get)
  // has nothing to keep on a create, so it is dropped, never stored.
  const config = stripSecretPlaceholders(decryptSensitiveFields(input.config ?? {}))
  const credentials = stripSecretPlaceholders(decryptSensitiveFields(input.credentials ?? {}))
  validateValues(definition, config, credentials)
  const label = input.display_name?.trim() || definition.name

  const created = await insertConnector(ctx, definition, label, config, credentials, true, templateKeysFor(definition, input))
  await audit(ctx, {
    objectType: 'integration', objectId: created.connectorId, action: 'create',
    summary: `Enabled ${definition.name} connector "${label}"`,
    metadata: { kind: 'connector', connector_key: input.connector_key, integration_id: created.integration.id },
  })
  await syncChange(ctx, 'connector', { id: created.connectorId, name: label })
  return {
    connector: { id: created.connectorId, key: input.connector_key, display_name: label },
    integration: created.integration,
    references_created: created.references.length,
  }
}

export interface ConnectorUpdateInput {
  display_name?: string
  config?: Values
  credentials?: Values
  enabled?: boolean
  regenerate_references?: boolean
}

/**
 * Bring the generated references in line with the current template set
 * WITHOUT changing the ids of references that still exist: workflows,
 * agents, reports and forms point at those ids. Matched by template name
 * ("<label>: <template>"); new templates are inserted, templates that no
 * longer exist are deleted.
 */
/**
 * A regenerated reference keeps the response model captured from real calls
 * ("Load sample", Test): the catalogue's model only names top-level fields.
 */
export function keepCapturedModel(next: Record<string, any>, current: Record<string, any> | null | undefined): Record<string, any> {
  const stored = normalizeResponseSchema(current?.response_schema)
  if (!stored || !(stored.samples || stored.source === 'sample' || stored.source === 'manual')) return next
  return { ...next, response_schema: stored }
}

async function replaceReferences(ctx: ServiceContext, definition: ConnectorDefinition, integrationId: string, label: string) {
  const rows = referenceRowsFor(definition, ctx, integrationId, label)
  const { data: existing, error: loadError } = await ctx.supabase.from('integration_references')
    .select('id, name, inputs, request_config').eq('integration_id', integrationId).eq('tenant_id', ctx.tenantId)
  if (loadError) throw dbError(loadError)
  // Custom references (request_config.origin = 'custom') are the designer's
  // own: regeneration never matches, overwrites or deletes them.
  const generated = ((existing ?? []) as any[]).filter((ref) => ref?.request_config?.origin !== 'custom')
  const byName = new Map<string, any>()
  for (const ref of generated) {
    const suffix = templateSuffix(String(ref.name ?? ''), label)
    if (!byName.has(suffix)) byName.set(suffix, ref)
  }
  const keep = new Set<string>()
  const inserts: typeof rows = []
  for (const row of rows) {
    const current = byName.get(templateSuffix(row.name, label))
    if (!current) { inserts.push(row); continue }
    keep.add(String(current.id))
    // Keep input ids stable too (workflow input mappings may refer to them).
    const oldInputs = new Map<string, any>(((current.inputs ?? []) as any[]).map((input: any) => [String(input.name), input]))
    const inputs = row.inputs.map((input: any) => ({ ...input, id: oldInputs.get(String(input.name))?.id ?? input.id }))
    const { error } = await ctx.supabase.from('integration_references')
      .update({ name: row.name, description: row.description, inputs, outputs: row.outputs, request_config: keepCapturedModel(row.request_config, current.request_config) })
      .eq('id', current.id).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
  }
  if (inserts.length > 0) {
    const { error } = await ctx.supabase.from('integration_references').insert(inserts)
    if (error) throw dbError(error)
  }
  const stale = generated.map((ref) => String(ref.id)).filter((id) => !keep.has(id))
  if (stale.length > 0) {
    const { error } = await ctx.supabase.from('integration_references').delete().in('id', stale).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
  }
  return rows.length
}

/**
 * Update a connector and keep its backing integration in step.
 *  - mode 'merge' (API/MCP): config/credentials are patched over the stored values.
 *  - mode 'replace' (settings UI): the given objects replace the stored ones.
 * Either way '__SECRET__' sentinels keep the stored value (and are never
 * stored themselves). `expectedUpdatedAt` (the settings UI: the row's
 * updated_at when the form loaded) refuses a replace over a connector that
 * changed since — a stale form would otherwise wipe what was saved meanwhile.
 */
export async function updateConnector(
  ctx: ServiceContext,
  connectorId: string,
  input: ConnectorUpdateInput,
  options: { mode?: 'merge' | 'replace'; expectedUpdatedAt?: string | null } = {},
) {
  requirePerm(ctx, 'integrations.edit')
  const connector = await loadOwned(ctx, connectorId, 'edit')
  const definition = requireDefinition(connector.connector_key)
  const mode = options.mode ?? 'merge'
  if (options.expectedUpdatedAt && connector.updated_at && Date.parse(String(connector.updated_at)) !== Date.parse(options.expectedUpdatedAt)) {
    throw ServiceError.conflict('This connector was changed since this screen loaded it. Close and reopen it to see the saved values, then make your change again.')
  }

  // Decrypt both the stored row and any round-tripped values so validation
  // and buildIntegrationConfig always operate on plaintext.
  const storedConfig = decryptSensitiveFields(connector.config ?? {})
  const storedCredentials = decryptSensitiveFields(connector.credentials ?? {})
  const next = (stored: Values, incoming: Values | undefined) => {
    if (incoming === undefined) return stored
    const resolved = decryptSensitiveFields(resolveSecretPlaceholders(incoming, stored))
    return stripSecretPlaceholders(mode === 'merge' ? { ...stored, ...resolved } : resolved)
  }
  const nextConfig = next(storedConfig, input.config)
  const nextCredentials = next(storedCredentials, input.credentials)
  validateValues(definition, nextConfig, nextCredentials)

  const label = input.display_name?.trim() || connector.display_name || definition.name
  const connectorUpdates: Values = { updated_at: new Date().toISOString() }
  if (input.display_name !== undefined) connectorUpdates.display_name = label
  if (input.config !== undefined) connectorUpdates.config = encryptSensitiveFields(nextConfig)
  if (input.credentials !== undefined) connectorUpdates.credentials = encryptSensitiveFields(nextCredentials)
  if (input.enabled !== undefined) connectorUpdates.is_enabled = input.enabled

  const { error: connectorError } = await ctx.supabase.from('tenant_connectors')
    .update(connectorUpdates).eq('id', connectorId).eq('tenant_id', ctx.tenantId)
  if (connectorError) throw dbError(connectorError)

  if (connector.integration_id) {
    const integrationUpdates: Values = {}
    if (input.config !== undefined || input.credentials !== undefined) {
      integrationUpdates.config = encryptSensitiveFields(integrationConfigFor(definition, nextConfig, nextCredentials))
    }
    if (input.enabled !== undefined) integrationUpdates.is_active = input.enabled
    if (input.display_name !== undefined) integrationUpdates.name = `${label} (Connector)`
    if (Object.keys(integrationUpdates).length > 0) {
      const { error } = await ctx.supabase.from('integrations')
        .update(integrationUpdates).eq('id', connector.integration_id).eq('tenant_id', ctx.tenantId)
      if (error) throw dbError(error)
    }
  }

  let referencesRegenerated = 0
  if (input.regenerate_references) {
    if (!connector.integration_id) throw ServiceError.validation('Connector has no linked integration')
    referencesRegenerated = await replaceReferences(ctx, definition, connector.integration_id, label)
  }

  await audit(ctx, {
    objectType: 'integration', objectId: connectorId, action: 'update',
    summary: `Updated connector "${label}"`,
    metadata: {
      kind: 'connector', connector_key: connector.connector_key,
      fields: Object.keys(input).filter((key) => (input as Values)[key] !== undefined),
    },
  })
  await syncChange(ctx, 'connector', { id: connectorId, name: label })
  return {
    id: connectorId,
    display_name: label,
    updated_at: connectorUpdates.updated_at as string,
    enabled: input.enabled ?? connector.is_enabled,
    references_regenerated: Boolean(input.regenerate_references),
    reference_count: input.regenerate_references ? referencesRegenerated : undefined,
  }
}

/** Enable/disable the connector and its backing integration. */
export async function setConnectorEnabled(ctx: ServiceContext, connectorId: string, enabled: boolean) {
  requirePerm(ctx, 'integrations.edit')
  const connector = await loadOwnedForWrite(ctx, connectorId)
  const { error } = await ctx.supabase.from('tenant_connectors')
    .update({ is_enabled: enabled, updated_at: new Date().toISOString() })
    .eq('id', connectorId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  if (connector.integration_id) {
    const { error: intError } = await ctx.supabase.from('integrations')
      .update({ is_active: enabled }).eq('id', connector.integration_id).eq('tenant_id', ctx.tenantId)
    if (intError) throw dbError(intError)
  }
  await audit(ctx, {
    objectType: 'integration', objectId: connectorId, action: 'toggle',
    summary: `${enabled ? 'Enabled' : 'Disabled'} connector "${connector.display_name ?? connector.connector_key}"`,
    metadata: { kind: 'connector', connector_key: connector.connector_key, enabled },
  })
  await syncChange(ctx, 'connector', { id: connectorId, name: connector.display_name })
  return { id: connectorId, enabled }
}

/** Delete the connector, its generated references and its backing integration. */
export async function deleteConnector(ctx: ServiceContext, connectorId: string) {
  requirePerm(ctx, 'integrations.delete')
  const connector = await loadOwnedForWrite(ctx, connectorId, 'delete')
  if (connector.integration_id) {
    const { error } = await ctx.supabase.from('integration_references')
      .delete().eq('integration_id', connector.integration_id).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
  }
  const { error: connectorError } = await ctx.supabase.from('tenant_connectors')
    .delete().eq('id', connectorId).eq('tenant_id', ctx.tenantId)
  if (connectorError) throw dbError(connectorError)
  if (connector.integration_id) {
    const { error } = await ctx.supabase.from('integrations')
      .delete().eq('id', connector.integration_id).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
  }
  await audit(ctx, {
    objectType: 'integration', objectId: connectorId, action: 'delete',
    summary: `Deleted connector "${connector.display_name ?? connector.connector_key}"`,
    metadata: { kind: 'connector', connector_key: connector.connector_key, integration_id: connector.integration_id ?? null },
  })
  await syncChange(ctx, 'connector', { id: connectorId, name: connector.display_name }, 'delete')
  return { deleted: true as const, id: connectorId, integration_id: (connector.integration_id ?? null) as string | null }
}

/** Replace the generated references with the current template set. */
export async function regenerateConnectorReferences(ctx: ServiceContext, connectorId: string) {
  requirePerm(ctx, 'integrations.manage_references')
  const connector = await loadOwned(ctx, connectorId, 'edit')
  if (!connector.integration_id) throw ServiceError.validation('Connector has no linked integration')
  const definition = requireDefinition(connector.connector_key)
  const count = await replaceReferences(ctx, definition, connector.integration_id, connector.display_name || definition.name)
  await audit(ctx, {
    objectType: 'integration', objectId: connectorId, action: 'update',
    summary: `Regenerated ${count} reference(s) for connector "${connector.display_name ?? definition.name}"`,
    metadata: { kind: 'connector', connector_key: connector.connector_key, reference_count: count },
  })
  return { id: connectorId, count }
}

export interface ConnectorTestResult {
  status: string
  message: string
  hint?: string
  [key: string]: unknown
}

/**
 * Test connector values (saved or not): field validation → preflight →
 * database connection test or connector-specific HTTP probe (egress guarded).
 * With `connectorId` the outcome is recorded on the connector and its
 * backing integration.
 */
export async function testConnector(
  ctx: ServiceContext,
  input: { connector_key: string; config?: Values; credentials?: Values; connector_id?: string },
): Promise<ConnectorTestResult> {
  requirePerm(ctx, 'integrations.test')
  const definition = requireDefinition(input.connector_key)
  const owned = input.connector_id ? await loadOwned(ctx, input.connector_id, 'execute') : null
  if (owned && owned.connector_key !== input.connector_key) throw ServiceError.validation('connector_key does not match the connector')
  // Edit UIs send '__SECRET__' (or ciphertext) for stored secrets — restore
  // them from the saved connector, then decrypt before validating/probing.
  const config = decryptSensitiveFields(owned ? resolveSecretPlaceholders(input.config ?? {}, owned.config ?? {}) : (input.config ?? {}))
  const credentials = decryptSensitiveFields(owned ? resolveSecretPlaceholders(input.credentials ?? {}, owned.credentials ?? {}) : (input.credentials ?? {}))
  validateValues(definition, config, credentials)

  const record = async (result: ConnectorTestResult) => {
    if (!owned) return
    const row = {
      last_tested_at: new Date().toISOString(),
      last_test_status: result.status,
      last_test_message: result.hint ? `${result.message} Hint: ${result.hint}` : result.message,
    }
    await ctx.supabase.from('tenant_connectors').update(row).eq('id', owned.id).eq('tenant_id', ctx.tenantId)
    if (owned.integration_id) {
      await ctx.supabase.from('integrations').update(row).eq('id', owned.integration_id).eq('tenant_id', ctx.tenantId)
    }
  }

  const preflight = runConnectorPreflight(input.connector_key, config, credentials) as ConnectorTestResult | null
  if (preflight) {
    await record(preflight)
    return preflight
  }

  const integrationConfig = definition.buildIntegrationConfig(config, credentials) as any
  let result: ConnectorTestResult
  try {
    const isDatabase = integrationConfig.headers?._executor === 'database' ||
      DATABASE_CONNECTOR_KEYS.includes(input.connector_key) ||
      /^(postgresql|mssql|mysql|oracle|mongodb|snowflake):\/\//.test(integrationConfig.base_url ?? '')

    if (integrationConfig.auth_config?._executor === 'sftp') {
      // SSH handshake + login; reports the host key fingerprint to pin.
      const { testSftpConnection } = await import('@/lib/sftp-executor')
      const sftp = await testSftpConnection(integrationConfig.auth_config)
      const message = sftp.fingerprint && !sftp.message.includes(sftp.fingerprint)
        ? `${sftp.message} Host key fingerprint: ${sftp.fingerprint}`
        : sftp.message
      result = buildConnectorTestResult(input.connector_key, message, sftp.success ? 'success' : 'error') as ConnectorTestResult
    } else if (isDatabase) {
      const { parseDbConfig, testConnection } = await import('@/lib/db-connector')
      const dbConfig = parseDbConfig({
        ...integrationConfig,
        auth_config: {
          ...(integrationConfig.auth_config ?? {}),
          username: credentials.username || integrationConfig.auth_config?.username || '',
          password: credentials.password || integrationConfig.auth_config?.password || '',
        },
      })
      if (!dbConfig) return buildConnectorTestResult(input.connector_key, 'The connector configuration is incomplete for database testing.') as ConnectorTestResult
      const db = await testConnection(dbConfig)
      result = buildConnectorTestResult(input.connector_key, db.message, db.success ? 'success' : 'error') as ConnectorTestResult
    } else {
      // base_url, or the webhook URL for webhook-only connectors (Teams) —
      // the same fallback the reference executor uses at run time.
      const { url: testUrl, fromWebhook } = resolveConnectorProbeUrl(integrationConfig)
      if (!testUrl || (!testUrl.startsWith('http://') && !testUrl.startsWith('https://'))) {
        // Never echo a webhook URL: it carries its signature.
        const shown = fromWebhook ? '(webhook URL)' : (testUrl || '(empty)')
        return { status: 'error', message: `Invalid ${fromWebhook ? 'webhook' : 'base'} URL: ${shown}. Expected http:// or https://` }
      }
      const probe = await runConnectorProbe(input.connector_key, config, credentials, integrationConfig, { tenantId: ctx.tenantId, actorUserId: ctx.actorId ?? null })
      result = buildConnectorTestResult(input.connector_key, probe.message, probe.ok ? 'success' : 'error', probe.statusCode) as ConnectorTestResult
      // Model servers: the models found (the agent / Agent model fields suggest them too).
      if (probe.models) result.models = probe.models
    }
  } catch (error: any) {
    result = buildConnectorTestResult(input.connector_key, error?.message || 'Connection failed') as ConnectorTestResult
  }
  await record(result)
  return result
}

/** Test a saved connector with its stored values. */
export async function testSavedConnector(ctx: ServiceContext, connectorId: string) {
  requirePerm(ctx, 'integrations.test')
  const connector = await loadOwned(ctx, connectorId, 'execute')
  return testConnector(ctx, {
    connector_key: connector.connector_key,
    config: connector.config ?? {},
    credentials: connector.credentials ?? {},
    connector_id: connectorId,
  })
}

// ─── Config as code ─────────────────────────────────────────────────────────
//
// The manifest 'connectors' section (lib/portability/export.ts) carries the
// non-secret part of a tenant connector: credentials are always '__SECRET__'
// and the generated integration/references travel only as ids (for remapping
// workflows that use them), never as assets of their own.

/** A 'connectors' manifest asset. */
export interface ConnectorManifestAsset {
  id?: string
  name: string
  connector_key: string
  config?: Values
  credentials?: Values
  is_enabled?: boolean
  generated_integration_id?: string | null
  generated_references?: Array<{ id: string; name: string }>
}

/** Only the definition's credential keys travel (or are accepted). */
function pickCredentials(definition: ConnectorDefinition, credentials: Values): Values {
  const keys = new Set(definition.credentialFields.map((field) => field.key))
  return Object.fromEntries(Object.entries(credentials ?? {}).filter(([key]) => keys.has(key)))
}

/** Required credential keys that are blank (or still a placeholder) for these values. */
export function connectorMissingCredentials(connectorKey: string, credentials: Values): string[] {
  const definition = getConnectorDefinition(connectorKey)
  if (!definition) return []
  const values = Object.fromEntries(Object.entries(credentials ?? {}).filter(([, value]) => value !== SECRET_PLACEHOLDER))
  return getMissingConnectorFields(definition.credentialFields, values).map((field) => field.key)
}

/** Name of a generated reference without its connector label ("Slack: Send Message" → "Send Message"). */
function templateSuffix(name: string, label: string): string {
  const prefix = `${label}: `
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

/**
 * source → local ids of a connector's generated integration and references
 * (matched by template name), so workflows/agents using them remap.
 */
export async function connectorGeneratedIdMap(ctx: ServiceContext, asset: ConnectorManifestAsset, localConnectorId: string) {
  const integration: Record<string, string> = {}
  const reference: Record<string, string> = {}
  const { data: local } = await ctx.supabase.from('tenant_connectors')
    .select('id, display_name, integration_id').eq('id', localConnectorId).eq('tenant_id', ctx.tenantId).maybeSingle()
  const integrationId = (local as any)?.integration_id as string | null | undefined
  if (!integrationId) return { integration, reference }
  if (asset.generated_integration_id) integration[asset.generated_integration_id] = integrationId
  const incoming = Array.isArray(asset.generated_references) ? asset.generated_references : []
  if (incoming.length) {
    const { data: refs } = await ctx.supabase.from('integration_references')
      .select('id, name').eq('integration_id', integrationId).eq('tenant_id', ctx.tenantId)
    const byTemplate = new Map<string, string>()
    for (const ref of (refs ?? []) as Array<{ id: string; name: string }>) {
      byTemplate.set(templateSuffix(String(ref.name), String((local as any).display_name ?? '')), String(ref.id))
    }
    for (const ref of incoming) {
      const localId = ref?.id ? byTemplate.get(templateSuffix(String(ref.name ?? ''), asset.name)) : undefined
      if (localId) reference[ref.id] = localId
    }
  }
  return { integration, reference }
}

/**
 * Create or update a connector from a manifest asset (config apply, GitHub
 * deploy). '__SECRET__' keeps the stored credential on update and is dropped
 * on create; real values (e.g. CLI `${env:}` substitution) are encrypted and
 * stored. A connector whose required credentials end up missing is written
 * DISABLED (connector and integration) with a "needs credentials" warning,
 * whatever the manifest says about is_enabled. Generated references are
 * built from the definition on create and left in place on update (their
 * ids are referenced by workflows). Audit and sync capture are left to the
 * caller (one entry per apply).
 */
export async function applyConnectorManifest(ctx: ServiceContext, asset: ConnectorManifestAsset, existingId: string | null) {
  const definition = requireDefinition(String(asset?.connector_key ?? ''))
  const label = String(asset.name ?? '').trim() || definition.name
  const warnings: string[] = []
  const validateConfig = (config: Values, credentials: Values) => {
    try {
      validateConnectorFields(definition.fields, config, 'configuration fields')
      validateConnectorFieldFormats(definition.credentialFields, credentials, 'credentials')
      validateConnectorFieldFormats(definition.fields, config, 'configuration fields')
    } catch (error: any) {
      throw ServiceError.validation(error?.message ?? 'Connector validation failed')
    }
  }
  const needsCredentials = (credentials: Values, verb: string) => {
    const missing = getMissingConnectorFields(definition.credentialFields, credentials).map((field) => field.key)
    if (missing.length) warnings.push(`Connector "${label}" needs credentials (${missing.join(', ')}); ${verb} disabled — set them and enable it`)
    return missing.length > 0
  }

  let connectorId: string
  let created = false
  if (!existingId) {
    requirePerm(ctx, 'integrations.create')
    const config = decryptSensitiveFields(resolveSecretPlaceholders(asset.config ?? {}))
    const credentials = pickCredentials(definition, decryptSensitiveFields(resolveSecretPlaceholders(asset.credentials ?? {})))
    validateConfig(config, credentials)
    const enabled = !needsCredentials(credentials, 'created') && asset.is_enabled !== false
    const inserted = await insertConnector(ctx, definition, label, config, credentials, enabled)
    connectorId = inserted.connectorId
    created = true
  } else {
    requirePerm(ctx, 'integrations.edit')
    const connector = await loadOwned(ctx, existingId, 'edit')
    if (connector.connector_key !== definition.key) {
      throw ServiceError.validation(`connector_key cannot change (local connector is ${connector.connector_key})`)
    }
    const storedConfig = decryptSensitiveFields(connector.config ?? {})
    const storedCredentials = decryptSensitiveFields(connector.credentials ?? {})
    // Config is replaced by the manifest's; credentials merge, so a key left
    // out of a file never wipes a stored secret.
    const config = asset.config === undefined ? storedConfig : decryptSensitiveFields(resolveSecretPlaceholders(asset.config, storedConfig))
    const credentials = asset.credentials === undefined ? storedCredentials
      : { ...storedCredentials, ...pickCredentials(definition, decryptSensitiveFields(resolveSecretPlaceholders(asset.credentials, storedCredentials))) }
    validateConfig(config, credentials)
    const enabled = !needsCredentials(credentials, 'kept') && (asset.is_enabled ?? connector.is_enabled) !== false

    const { error } = await ctx.supabase.from('tenant_connectors').update({
      display_name: label,
      config: encryptSensitiveFields(config),
      credentials: encryptSensitiveFields(credentials),
      is_enabled: enabled,
      updated_at: new Date().toISOString(),
    }).eq('id', existingId).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
    if (connector.integration_id) {
      const { error: intError } = await ctx.supabase.from('integrations').update({
        name: `${label} (Connector)`,
        config: encryptSensitiveFields(integrationConfigFor(definition, config, credentials)),
        is_active: enabled,
      }).eq('id', connector.integration_id).eq('tenant_id', ctx.tenantId)
      if (intError) throw dbError(intError)
    }
    connectorId = existingId
  }

  const idMap = await connectorGeneratedIdMap(ctx, asset, connectorId)
  return { id: connectorId, created, warnings, idMap }
}
