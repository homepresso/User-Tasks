import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // 32-byte key so encryptSensitiveFields really encrypts in these tests.
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
})

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
// Session contexts read connector credentials with the service role (lib/connectors/secrets): same memory DB.
const service = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => service.db }))

import { decryptSensitiveFields, encryptSensitiveFields } from '@/lib/secret-fields'
import type { ServiceContext } from '@/lib/services/context'
import * as connectors from '@/lib/services/connectors'
import { CONNECTOR_CATALOG, getConnectorDefinition } from '@/lib/connectors/registry'
import { connectorFormSync } from '@/lib/connectors/form-state'
import { SECRET_PLACEHOLDER } from '@/lib/services/_shared'
import { createMemorySupabase } from './fixtures/supabase-memory'

const ALL = ['integrations.view', 'integrations.create', 'integrations.edit', 'integrations.test', 'integrations.delete', 'integrations.manage_references']
const ctxFor = (supabase: ReturnType<typeof createMemorySupabase>): ServiceContext => (service.db = supabase, {
  supabase: supabase as unknown as ServiceContext['supabase'], tenantId: 'tenant-a', actorId: 'user-1', permissions: new Set(ALL), authKind: 'session', source: 'ui',
} as ServiceContext)

const firebase = getConnectorDefinition('firebase')!
const SA = JSON.stringify({ type: 'service_account', project_id: 'proj-1', client_email: 'bot@proj-1.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' })
// Every Firebase field set, each to a non-default value: selects, textareas,
// visibleWhen fields, the sensitive-named config field web_api_key, and both credentials.
const CONFIG = {
  access_mode: 'read_only',
  read_only_functions: 'adminListPromoCodes\nadminListGiftCards',
  project_id: 'proj-1',
  database_id: 'named-db',
  storage_bucket: 'proj-1.appspot.com',
  database_url: 'https://proj-1-default-rtdb.firebaseio.com',
  functions_region: 'europe-west1',
  web_api_key: 'AIzaSyExampleKey123',
  function_act_as: 'email_match_or_fixed',
  default_function_uid: 'k3JfUid0000000000000000000000',
  function_hosts: 'api.example.com',
  services: 'firestore, auth, fcm',
  webhook_signature_header: 'X-Other-Signature',
  webhook_signature_mode: 'body',
}
const CREDENTIALS = { service_account_json: SA, webhook_secret: 'whsec-long-random' }
const UPDATED_AT = '2026-12-01T10:00:00.000Z'

function seed() {
  return createMemorySupabase({
    integrations: [{ id: 'int-fb', tenant_id: 'tenant-a', name: 'Firebase (Connector)', type: 'firebase', is_active: true, config: encryptSensitiveFields(connectors.integrationConfigFor(firebase, CONFIG, CREDENTIALS)) }],
    integration_references: [],
    tenant_connectors: [{
      id: 'conn-fb', tenant_id: 'tenant-a', connector_key: 'firebase', display_name: 'Firebase', integration_id: 'int-fb', is_enabled: true,
      config: encryptSensitiveFields(CONFIG), credentials: encryptSensitiveFields(CREDENTIALS), updated_at: UPDATED_AT,
    }],
  })
}

describe('connector edit screen: open → save with no edits', () => {
  it('every saved value (all field types, visibleWhen, sensitive config) round-trips unchanged', async () => {
    const supabase = seed()
    const ctx = ctxFor(supabase)
    const integrationBefore = decryptSensitiveFields(supabase.tables.integrations[0].config)
    // What the edit form loads: the masked connector row.
    const { connector } = await connectors.getConnector(ctx, 'conn-fb')
    expect(connector.config.web_api_key).toBe(SECRET_PLACEHOLDER)
    expect(connector.config.function_act_as).toBe('email_match_or_fixed')
    // Save exactly that back (the settings UI: replace mode, with the row's updated_at).
    await connectors.updateConnector(ctx, 'conn-fb', { config: connector.config, credentials: connector.credentials }, { mode: 'replace', expectedUpdatedAt: UPDATED_AT })
    const row = supabase.tables.tenant_connectors[0]
    expect(decryptSensitiveFields(row.config)).toEqual(CONFIG)
    expect(decryptSensitiveFields(row.credentials)).toEqual(CREDENTIALS)
    expect(decryptSensitiveFields(supabase.tables.integrations[0].config)).toEqual(integrationBefore)
    expect(JSON.stringify(decryptSensitiveFields(supabase.tables.integrations[0].config))).not.toContain(SECRET_PLACEHOLDER)
  })

  it('refuses a save from a form loaded before the connector last changed (a stale form would wipe fields)', async () => {
    const supabase = seed()
    const ctx = ctxFor(supabase)
    const stale = { ...CONFIG, function_act_as: 'fixed', default_function_uid: '' }
    await expect(connectors.updateConnector(ctx, 'conn-fb', { config: stale, credentials: { service_account_json: SECRET_PLACEHOLDER } }, { mode: 'replace', expectedUpdatedAt: '2026-11-30T09:00:00.000Z' }))
      .rejects.toMatchObject({ code: 'conflict' })
    expect(decryptSensitiveFields(supabase.tables.tenant_connectors[0].config)).toEqual(CONFIG)
    // The same instant in another format is not a conflict; the result carries the new updated_at.
    const result = await connectors.updateConnector(ctx, 'conn-fb', { config: CONFIG }, { mode: 'replace', expectedUpdatedAt: '2026-12-01T10:00:00+00:00' })
    expect(Date.parse(result.updated_at)).toBeGreaterThan(Date.parse(UPDATED_AT))
  })
})

describe('the masked placeholder is never stored', () => {
  it('a placeholder with no stored value is dropped (update, merge and replace)', async () => {
    const supabase = createMemorySupabase({
      integrations: [{ id: 'int-fb', tenant_id: 'tenant-a', name: 'Firebase (Connector)', type: 'firebase', is_active: true, config: {} }],
      integration_references: [],
      tenant_connectors: [{ id: 'conn-fb', tenant_id: 'tenant-a', connector_key: 'firebase', display_name: 'Firebase', integration_id: 'int-fb', is_enabled: true, config: { project_id: 'proj-1', database_id: '(default)' }, credentials: encryptSensitiveFields({ service_account_json: SA }) }],
    })
    const ctx = ctxFor(supabase)
    for (const mode of ['merge', 'replace'] as const) {
      await connectors.updateConnector(ctx, 'conn-fb', { config: { project_id: 'proj-1', database_id: '(default)', web_api_key: SECRET_PLACEHOLDER }, credentials: { service_account_json: SECRET_PLACEHOLDER, webhook_secret: SECRET_PLACEHOLDER } }, { mode })
      const row = supabase.tables.tenant_connectors[0]
      expect(decryptSensitiveFields(row.config)).toEqual({ project_id: 'proj-1', database_id: '(default)' })
      expect(decryptSensitiveFields(row.credentials)).toEqual({ service_account_json: SA })
      const auth = decryptSensitiveFields(supabase.tables.integrations[0].config).auth_config
      expect(auth.web_api_key).toBe('')
      expect(auth.service_account_json).toBe(SA)
      expect(JSON.stringify(decryptSensitiveFields(supabase.tables.integrations[0].config))).not.toContain(SECRET_PLACEHOLDER)
    }
  })

  it('a stored value that is itself the placeholder is not kept', async () => {
    const supabase = createMemorySupabase({
      integrations: [{ id: 'int-fb', tenant_id: 'tenant-a', name: 'Firebase (Connector)', type: 'firebase', is_active: true, config: {} }],
      integration_references: [],
      tenant_connectors: [{ id: 'conn-fb', tenant_id: 'tenant-a', connector_key: 'firebase', display_name: 'Firebase', integration_id: 'int-fb', is_enabled: true, config: encryptSensitiveFields({ database_id: '(default)', web_api_key: SECRET_PLACEHOLDER }), credentials: encryptSensitiveFields({ service_account_json: SA }) }],
    })
    await connectors.updateConnector(ctxFor(supabase), 'conn-fb', { config: { database_id: '(default)', web_api_key: SECRET_PLACEHOLDER } }, { mode: 'replace' })
    expect(decryptSensitiveFields(supabase.tables.tenant_connectors[0].config)).toEqual({ database_id: '(default)' })
    expect(decryptSensitiveFields(supabase.tables.integrations[0].config).auth_config.web_api_key).toBe('')
  })

  it('create drops placeholders (e.g. a config copied from a masked read)', async () => {
    const supabase = createMemorySupabase({ integrations: [], integration_references: [], tenant_connectors: [] })
    await connectors.createConnector(ctxFor(supabase), { connector_key: 'firebase', config: { project_id: 'proj-1', database_id: '(default)', web_api_key: SECRET_PLACEHOLDER }, credentials: { service_account_json: SA }, reference_mode: 'none' })
    expect(decryptSensitiveFields(supabase.tables.tenant_connectors[0].config)).toEqual({ project_id: 'proj-1', database_id: '(default)' })
    expect(decryptSensitiveFields(supabase.tables.integrations[0].config).auth_config.web_api_key).toBe('')
  })

  it('no connector builds an integration config holding the placeholder, whatever it is given', () => {
    for (const definition of CONNECTOR_CATALOG) {
      const all = (fields: typeof definition.fields) => Object.fromEntries(fields.map((f) => [f.key, SECRET_PLACEHOLDER]))
      let built: unknown
      try { built = connectors.integrationConfigFor(definition, all(definition.fields), all(definition.credentialFields)) } catch { continue }
      expect(JSON.stringify(built), definition.key).not.toContain(SECRET_PLACEHOLDER)
    }
    expect(connectors.stripSecretPlaceholders({ a: SECRET_PLACEHOLDER, b: ['x', SECRET_PLACEHOLDER], c: { d: SECRET_PLACEHOLDER, e: 1 } })).toEqual({ b: ['x'], c: { e: 1 } })
  })
})

describe('edit screen sync with the saved row', () => {
  it('adopts a newer saved row while unedited; flags it over unsaved edits; ignores older or equal rows', () => {
    expect(connectorFormSync('2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z', false)).toBe('adopt')
    expect(connectorFormSync('2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z', true)).toBe('stale')
    expect(connectorFormSync('2026-12-01T10:05:00Z', '2026-12-01T10:00:00Z', false)).toBe('keep') // just saved; the list has not refetched yet
    expect(connectorFormSync('2026-12-01T10:00:00Z', '2026-12-01T10:00:00+00:00', false)).toBe('keep')
    expect(connectorFormSync(null, null, false)).toBe('keep')
    expect(connectorFormSync(null, '2026-12-01T10:00:00Z', false)).toBe('adopt')
  })
})
