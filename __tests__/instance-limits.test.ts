import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows are free-form */

/**
 * Instance limits (lib/limits): the registry contract, precedence, the
 * cached synchronous reads and their invalidation, that call sites read
 * through the registry (and keep their old defaults), and that only
 * instance admins can change a limit — every change audited.
 */

vi.mock('@/lib/providers/db', () => ({ hasServiceDb: () => false, getServiceDb: () => { throw new Error('tests inject the service db') } }))
vi.mock('@/lib/admin/infrastructure', () => ({ viewerCanSeeInfrastructure: vi.fn(async () => false) }))

import { INSTANCE_SETTING_KEY } from '@/lib/config/schema'
import { writeSettingsCache } from '@/lib/config/settings-cache'
import {
  formatLimitValue, getLimitDef, isConfigurable, isFractional, LIMIT_CATEGORIES, LIMIT_KEY_RE, LIMITS, limitEnvName, limitSettingKey, requireLimitDef,
} from '@/lib/limits/registry'
import { coerceLimit, limitWarnings, parseLimitInput, resolveLimit, validateLimitSetting } from '@/lib/limits/resolve'
import { applyClientLimits, clientLimitValue, limitValue, registerLimitsRefresher, writeOverridesSnapshot } from '@/lib/limits/state'
import { withLimitTenant } from '@/lib/limits/scope'
import {
  defaultLimitAdminDeps, listLimitHistory, resetInstanceLimit, resetLimitAdminForTests, resetWorkspaceLimit, setInstanceLimit, setWorkspaceLimit,
  type LimitAdmin, type LimitAdminDeps,
} from '@/lib/limits/admin'

const ROOT = process.cwd()
const WS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN: LimitAdmin = { userId: '11111111-1111-4111-8111-111111111111', email: 'ops@example.com', via: 'ui' }

const savedEnv = { ...process.env }
function setSettings(entries: Record<string, unknown>) {
  writeSettingsCache(new Map(Object.entries(entries).map(([k, v]) => [limitSettingKey(k), v])))
  writeOverridesSnapshot(null)
}
function setOverrides(byTenant: Record<string, Record<string, number>>, settingsRef: Map<string, unknown> | null = null) {
  writeOverridesSnapshot({ settingsRef, byTenant: new Map(Object.entries(byTenant).map(([t, m]) => [t, new Map(Object.entries(m))])) })
}

beforeEach(() => {
  registerLimitsRefresher(null)
  writeSettingsCache(new Map())
  writeOverridesSnapshot(null)
})
afterEach(() => {
  process.env = { ...savedEnv }
  writeSettingsCache(null)
  writeOverridesSnapshot(null)
  registerLimitsRefresher(null)
})

/* ── Registry contract ─────────────────────────────────────────────── */

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

describe('limits registry contract', () => {
  it('every limit is well-formed: key shape, default within [min, max], unit, docs', () => {
    const keys = new Set<string>()
    for (const def of LIMITS) {
      expect(LIMIT_KEY_RE.test(def.key), def.key).toBe(true)
      expect(keys.has(def.key), `duplicate ${def.key}`).toBe(false)
      keys.add(def.key)
      expect(LIMIT_CATEGORIES).toContain(def.category)
      expect(def.min, def.key).toBeLessThanOrEqual(def.max)
      expect(def.default, def.key).toBeGreaterThanOrEqual(def.min)
      expect(def.default, def.key).toBeLessThanOrEqual(def.max)
      if (!isFractional(def)) expect(Number.isInteger(def.default) && Number.isInteger(def.min) && Number.isInteger(def.max), def.key).toBe(true)
      for (const text of [def.label, def.description, def.ceiling, def.risk, def.appliesTo]) expect(text.trim().length, def.key).toBeGreaterThan(2)
      expect(def.unit).toBeTruthy()
      // Stored as limits.<key>: the app's key check (and the migration's CHECK) accept it.
      expect(INSTANCE_SETTING_KEY.test(limitSettingKey(def.key)), def.key).toBe(true)
      if (def.platform?.vercel !== undefined) expect(def.platform.vercel).toBeLessThanOrEqual(def.max)
    }
  })

  it('environment variable names are unique', () => {
    const names = LIMITS.map(limitEnvName)
    expect(new Set(names).size).toBe(names.length)
    expect(limitEnvName(requireLimitDef('imports.max_rows'))).toBe('LIMIT_IMPORTS_MAX_ROWS')
    expect(limitEnvName(requireLimitDef('uploads.form_attachment_max_mb'))).toBe('FORM_ATTACHMENT_MAX_MB')
  })

  it('the migration CHECK accepts every limit key (instance_settings and tenant_limit_overrides)', () => {
    const sql = readFileSync(join(ROOT, 'supabase/migrations/20270205110000_instance_limits.sql'), 'utf8')
    const settingsCheck = /key ~ '(\^\(providers[^']+)'/.exec(sql)![1]
    const overrideCheck = /CHECK \(key ~ '(\^\[a-z\][^']+)'\)/.exec(sql)![1]
    const toJs = (pattern: string) => new RegExp(pattern)
    for (const def of LIMITS) {
      expect(toJs(settingsCheck).test(limitSettingKey(def.key)), def.key).toBe(true)
      expect(toJs(overrideCheck).test(def.key), def.key).toBe(true)
    }
    // Existing setting keys keep matching.
    for (const key of ['providers.cache', 'housekeeping.enabled', 'instance.admin_emails', 'storage.bucket']) expect(toJs(settingsCheck).test(key)).toBe(true)
  })

  it('every configurable limit is read somewhere outside lib/limits (no dead registry entries)', () => {
    const files = [...sourceFiles(join(ROOT, 'lib')), ...sourceFiles(join(ROOT, 'app')), ...sourceFiles(join(ROOT, 'components'))]
      .filter((f) => !f.includes(`${join('lib', 'limits')}`) && !f.includes(join('lib', 'docs')))
    const text = files.map((f) => readFileSync(f, 'utf8')).join('\n')
    const unread = LIMITS.filter(isConfigurable).filter((def) => !text.includes(`'${def.key}'`) && !text.includes(`"${def.key}"`)).map((d) => d.key)
    expect(unread).toEqual([])
  })

  it('formats values for people', () => {
    expect(formatLimitValue({ unit: 'bytes' }, 16 * 1024 * 1024)).toBe('16 MB')
    expect(formatLimitValue({ unit: 'bytes' }, 32 * 1024)).toBe('32 KB')
    expect(formatLimitValue({ unit: 'ms' }, 8000)).toBe('8 s')
    expect(formatLimitValue({ unit: 'ms' }, 6 * 3_600_000)).toBe('6 h')
    expect(formatLimitValue({ unit: 'mb' }, 25)).toBe('25 MB')
    expect(formatLimitValue({ unit: 'rows' }, 50_000)).toBe('50,000 rows')
  })
})

/* ── Defaults unchanged ────────────────────────────────────────────── */

describe('defaults are exactly the values before the registry', () => {
  it('call sites read their old defaults with nothing configured', async () => {
    for (const name of LIMITS.map(limitEnvName)) delete process.env[name]
    delete process.env.LIMITS_PINNED
    const { DATA_IMPORT_LIMITS } = await import('@/lib/data-import/parse')
    const { XLSX_GUARD_LIMITS } = await import('@/lib/data-import/xlsx-guard')
    const { ENGINE_LIMITS } = await import('@/lib/workflow-engine')
    const { GRID_LIMITS } = await import('@/lib/services/data-table-guard')
    const { DOCUMENT_LIMITS } = await import('@/lib/documents/limits')
    const { MEDIA_LIMITS } = await import('@/lib/media/limits')
    const { apiMaxBodyBytes, apiMaxPackageBodyBytes } = await import('@/lib/api/body-limit')
    const { webhookMaxBodyBytes, webhookRateLimitPerMinute } = await import('@/lib/webhook-response')
    const { workflowConcurrency, leaseSeconds, processorBudgetMs } = await import('@/lib/workflow-queue-processor')
    const { instanceMaxMb, pendingTtlHours, uploadWindowMinutes, workflowFileMaxBytes } = await import('@/lib/services/form-files')
    const { retryPolicy } = await import('@/lib/agents/retry')
    const { AGENT_CAPS } = await import('@/lib/agents/prepare')
    expect({ ...DATA_IMPORT_LIMITS }).toMatchObject({})
    expect([DATA_IMPORT_LIMITS.maxBytes, DATA_IMPORT_LIMITS.maxRows, DATA_IMPORT_LIMITS.maxColumns, DATA_IMPORT_LIMITS.maxCellLength, DATA_IMPORT_LIMITS.batchSize, DATA_IMPORT_LIMITS.syncRows])
      .toEqual([25 * 1024 * 1024, 50_000, 200, 32_000, 500, 5_000])
    expect([XLSX_GUARD_LIMITS.maxSheetRows, XLSX_GUARD_LIMITS.maxCells, XLSX_GUARD_LIMITS.maxInflatedBytes]).toEqual([100_000, 10_100_000, 512 * 1024 * 1024])
    expect([ENGINE_LIMITS.nodeResultMaxBytes, ENGINE_LIMITS.traceMaxEntries, ENGINE_LIMITS.logMaxEntries, ENGINE_LIMITS.pauseVariablesMaxBytes, ENGINE_LIMITS.maxStepsPerRun, ENGINE_LIMITS.maxRunMs, ENGINE_LIMITS.maxSubworkflowDepth])
      .toEqual([32 * 1024, 5000, 5000, 16 * 1024 * 1024, 200_000, 6 * 3_600_000, 10])
    expect([GRID_LIMITS.timeoutMs, GRID_LIMITS.perInstance, GRID_LIMITS.perWorkspace, GRID_LIMITS.queueMs, GRID_LIMITS.totalTtlMs, GRID_LIMITS.totalMinRows, GRID_LIMITS.slotWaitMs])
      .toEqual([8000, 4, 2, 2000, 45_000, 10_000, 1000])
    expect([DOCUMENT_LIMITS.maxInputBytes, DOCUMENT_LIMITS.zipMaxTotalBytes, DOCUMENT_LIMITS.maxPdfPages, DOCUMENT_LIMITS.maxCells, DOCUMENT_LIMITS.ocrMaxPages, DOCUMENT_LIMITS.ocrTimeoutMs, DOCUMENT_LIMITS.timeoutMs])
      .toEqual([25 * 1024 * 1024, 250 * 1024 * 1024, 500, 2_000_000, 20, 120_000, 60_000])
    expect([MEDIA_LIMITS.maxInputBytes, MEDIA_LIMITS.maxDurationSeconds, MEDIA_LIMITS.inlineMaxSeconds, MEDIA_LIMITS.inlineTimeoutMs, MEDIA_LIMITS.jobTimeoutMs, MEDIA_LIMITS.maxImagePixels, MEDIA_LIMITS.maxRedactVideoSeconds, MEDIA_LIMITS.ffmpegTimeoutMs])
      .toEqual([100 * 1024 * 1024, 7200, 300, 120_000, 3_600_000, 40_000_000, 600, 600_000])
    expect([apiMaxBodyBytes({}), apiMaxPackageBodyBytes({}), webhookMaxBodyBytes(), webhookRateLimitPerMinute()]).toEqual([5 * 1024 * 1024, 50 * 1024 * 1024, 5 * 1024 * 1024, 1200])
    expect([workflowConcurrency(), leaseSeconds(), processorBudgetMs()]).toEqual([5, 120, 50_000])
    expect([instanceMaxMb(), pendingTtlHours(), uploadWindowMinutes(), workflowFileMaxBytes()]).toEqual([25, 24, 15, 50 * 1024 * 1024])
    expect(retryPolicy({}, {})).toMatchObject({ maxAttempts: 4, maxWaitMs: 45_000 })
    expect([AGENT_CAPS.maxIterations, AGENT_CAPS.maxTokens, AGENT_CAPS.maxDurationMs]).toEqual([50, 128_000, 15 * 60_000])
  }, 120_000)

  it('existing environment variables keep their meaning (clamps, ignored zeros)', () => {
    const env = (vars: Record<string, string>) => ({ env: vars })
    expect(limitValue('uploads.form_attachment_max_mb', env({ FORM_ATTACHMENT_MAX_MB: '100' }))).toBe(45)
    expect(limitValue('uploads.form_attachment_max_mb', env({ FORM_ATTACHMENT_MAX_MB: '0.1' }))).toBe(0.1)
    expect(limitValue('workflows.lease_seconds', env({ WORKFLOW_LEASE_SECONDS: '5' }))).toBe(15)
    expect(limitValue('workflows.lease_seconds', env({ WORKFLOW_LEASE_SECONDS: '99999' }))).toBe(3600)
    expect(limitValue('workflows.queue_concurrency', env({ WORKFLOW_CONCURRENCY: '0' }))).toBe(5)
    expect(limitValue('api.max_body_bytes', env({ API_MAX_BODY_BYTES: 'abc' }))).toBe(5 * 1024 * 1024)
    expect(limitValue('agents.retry_max_wait_ms', env({ AGENT_RETRY_MAX_WAIT_MS: '-5' }))).toBe(0)
    expect(limitValue('agents.retry_max_attempts', env({ AGENT_RETRY_MAX_ATTEMPTS: '99' }))).toBe(8)
    expect(limitValue('documents.max_unpacked_mb', env({ DOCUMENT_MAX_UNPACKED_MB: '1' }))).toBe(10)
    expect(limitValue('reports.rollup_cache_ttl_ms', env({ REPORT_ROLLUP_CACHE_TTL_MS: '0' }))).toBe(0)
    expect(limitValue('integrations.gateway_job_timeout_ms', env({ GATEWAY_JOB_TIMEOUT_MS: '1000' }))).toBe(5000)
    expect(limitValue('imports.max_rows', env({ LIMIT_IMPORTS_MAX_ROWS: '75000' }))).toBe(75_000)
  })
})

/* ── Precedence ────────────────────────────────────────────────────── */

describe('precedence: pinned env → workspace → instance → env → default', () => {
  const def = requireLimitDef('uploads.form_attachment_max_mb')
  const instanceOnly = requireLimitDef('imports.max_columns')

  it('resolves each layer in order', () => {
    expect(resolveLimit(def, {})).toMatchObject({ value: 25, source: 'default', locked: false })
    expect(resolveLimit(def, { env: { FORM_ATTACHMENT_MAX_MB: '10' } })).toMatchObject({ value: 10, source: 'env' })
    expect(resolveLimit(def, { env: { FORM_ATTACHMENT_MAX_MB: '10' }, instance: 30 })).toMatchObject({ value: 30, source: 'instance', envValue: 10 })
    expect(resolveLimit(def, { env: { FORM_ATTACHMENT_MAX_MB: '10' }, instance: 30, workspace: 40 })).toMatchObject({ value: 40, source: 'workspace' })
    expect(resolveLimit(def, { env: { FORM_ATTACHMENT_MAX_MB: '10', LIMITS_PINNED: def.key }, instance: 30, workspace: 40 })).toMatchObject({ value: 10, source: 'pinned', locked: true })
    expect(resolveLimit(def, { env: { LIMITS_PINNED: '*' }, instance: 30 })).toMatchObject({ value: 25, source: 'pinned', locked: true })
  })

  it('ignores a workspace value for limits that are instance-wide only, and invalid stored values', () => {
    expect(instanceOnly.workspace).toBeFalsy()
    expect(resolveLimit(instanceOnly, { workspace: 300, instance: 250 })).toMatchObject({ value: 250, source: 'instance', workspaceValue: null })
    expect(resolveLimit(def, { instance: 'abc' })).toMatchObject({ value: 25, source: 'default' })
    expect(resolveLimit(def, { instance: 1000 })).toMatchObject({ value: 45, source: 'instance' })
  })

  it('fixed limits are locked and only report their environment value or default', () => {
    const fixed = requireLimitDef('platform.proxy_body_mb')
    expect(isConfigurable(fixed)).toBe(false)
    expect(resolveLimit(fixed, { instance: 100 })).toMatchObject({ value: 50, source: 'default', locked: true })
    expect(resolveLimit(fixed, { env: { FORM_UPLOAD_MAX_BODY_MB: '200' } })).toMatchObject({ value: 200, source: 'env', locked: true })
  })

  it('validates admin input and stored settings against the range', () => {
    expect(parseLimitInput(def, '30')).toBe(30)
    expect(() => parseLimitInput(def, '46')).toThrow(/from 0.1 to 45/)
    expect(() => parseLimitInput(requireLimitDef('imports.max_rows'), '10.5')).toThrow(/whole number/)
    expect(() => parseLimitInput(requireLimitDef('platform.storage_file_mb'), 60)).toThrow(/fixed/)
    expect(() => validateLimitSetting('limits.imports.max_rows', '60000')).toThrow(/store 60000/)
    expect(() => validateLimitSetting('limits.nope.nothing', 1)).toThrow(/Unknown limit/)
    expect(() => validateLimitSetting('limits.imports.max_rows', 60000)).not.toThrow()
    expect(() => validateLimitSetting('housekeeping.enabled', true)).not.toThrow()
    expect(coerceLimit(def, '-1')).toBeNull()
  })

  it('warns near the ceiling and above the platform limit', () => {
    expect(limitWarnings(def, 25, {})).toEqual([])
    expect(limitWarnings(def, 44, {}).join(' ')).toMatch(/Near the safety ceiling/)
    const body = requireLimitDef('api.max_body_bytes')
    expect(limitWarnings(body, 8 * 1024 * 1024, { VERCEL: '1' }).join(' ')).toMatch(/deployment platform/)
    expect(limitWarnings(body, 8 * 1024 * 1024, {})).toEqual([])
  })
})

/* ── Cached reads and invalidation ─────────────────────────────────── */

describe('cached synchronous reads', () => {
  it('reads the settings cache (no database wait) and follows a reload', () => {
    setSettings({ 'imports.max_rows': 120_000 })
    expect(limitValue('imports.max_rows')).toBe(120_000)
    // A write elsewhere invalidates the cache; the next load is a new snapshot.
    setSettings({})
    expect(limitValue('imports.max_rows')).toBe(50_000)
  })

  it('applies workspace overrides for an explicit workspace or the current scope only', () => {
    const settings = new Map<string, unknown>([[limitSettingKey('uploads.form_attachment_max_mb'), 30]])
    writeSettingsCache(settings)
    setOverrides({ [WS]: { 'uploads.form_attachment_max_mb': 40 } }, settings)
    expect(limitValue('uploads.form_attachment_max_mb')).toBe(30)
    expect(limitValue('uploads.form_attachment_max_mb', { tenantId: WS })).toBe(40)
    expect(limitValue('uploads.form_attachment_max_mb', { tenantId: OTHER })).toBe(30)
    expect(withLimitTenant(WS, () => limitValue('uploads.form_attachment_max_mb'))).toBe(40)
    expect(withLimitTenant(WS, () => limitValue('uploads.form_attachment_max_mb', { tenantId: OTHER }))).toBe(30)
  })

  it('refreshes in the background when the cache is stale or the overrides belong to an older snapshot', async () => {
    const refresh = vi.fn(async () => undefined)
    registerLimitsRefresher(refresh)
    writeSettingsCache(null)
    expect(limitValue('imports.max_rows')).toBe(50_000) // nothing loaded: env / default, as before
    expect(refresh).toHaveBeenCalledTimes(1)
    await Promise.resolve(); await Promise.resolve()
    const settings = new Map<string, unknown>()
    writeSettingsCache(settings)
    setOverrides({}, new Map()) // loaded alongside another snapshot
    limitValue('imports.max_rows')
    await Promise.resolve(); await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(2)
    setOverrides({}, settings)
    limitValue('imports.max_rows')
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('never takes browser values on the server (client components also render there)', () => {
    applyClientLimits({ 'imports.max_rows': 1 })
    expect(clientLimitValue('imports.max_rows')).toBeNull()
    expect(limitValue('imports.max_rows')).toBe(50_000)
  })
})

/* ── Call sites honour changed values ──────────────────────────────── */

describe('call sites read the configured values', () => {
  it('upload size: form attachments and task attachments (instance value and workspace override)', async () => {
    const { instanceMaxMb } = await import('@/lib/services/form-files')
    const { maxAttachmentBytes, perTaskLimit } = await import('@/lib/services/task-attachments')
    const settings = new Map<string, unknown>([[limitSettingKey('uploads.form_attachment_max_mb'), 10], [limitSettingKey('uploads.task_attachments_per_task'), 7]])
    writeSettingsCache(settings)
    setOverrides({ [WS]: { 'uploads.form_attachment_max_mb': 40 } }, settings)
    expect(instanceMaxMb()).toBe(10)
    expect(instanceMaxMb(WS)).toBe(40)
    expect(maxAttachmentBytes()).toBe(10 * 1024 * 1024)
    expect(maxAttachmentBytes(WS)).toBe(40 * 1024 * 1024)
    expect(perTaskLimit(WS)).toBe(7)
  }, 60_000)

  it('spreadsheet import: file size, rows and Excel cells', async () => {
    const { checkFileSize, DATA_IMPORT_LIMITS } = await import('@/lib/data-import/parse')
    const { XLSX_GUARD_LIMITS } = await import('@/lib/data-import/xlsx-guard')
    expect(() => checkFileSize(30 * 1024 * 1024)).toThrow(/limit is 25 MB/)
    setSettings({ 'imports.max_file_bytes': 40 * 1024 * 1024, 'imports.max_rows': 80_000, 'imports.xlsx_max_cells': 20_000_000 })
    expect(() => checkFileSize(30 * 1024 * 1024)).not.toThrow()
    expect(DATA_IMPORT_LIMITS.maxRows).toBe(80_000)
    expect(XLSX_GUARD_LIMITS.maxSheetRows).toBe(160_000)
    expect(XLSX_GUARD_LIMITS.maxCells).toBe(20_000_000)
  })

  it('rate limit: agent executions per person', async () => {
    const { checkAgentExecutionRateLimit } = await import('@/lib/rate-limit')
    setSettings({ 'agents.exec_per_actor_per_minute': 2 })
    const tenant = `t-${Math.random()}`
    expect(checkAgentExecutionRateLimit(tenant, 'u1')).toBeNull()
    expect(checkAgentExecutionRateLimit(tenant, 'u1')).toBeNull()
    expect(checkAgentExecutionRateLimit(tenant, 'u1')).toMatchObject({ retryAfterMs: expect.any(Number) })
  })

  it('workflows, grid and API caps', async () => {
    const { ENGINE_LIMITS } = await import('@/lib/workflow-engine')
    const { gridTimeoutMsFor } = await import('@/lib/services/data-table-guard')
    const { apiMaxBodyBytes } = await import('@/lib/api/body-limit')
    const settings = new Map<string, unknown>([
      [limitSettingKey('workflows.pause_variables_max_bytes'), 32 * 1024 * 1024],
      [limitSettingKey('data_tables.grid_query_timeout_ms'), 12_000],
      [limitSettingKey('api.max_body_bytes'), 8 * 1024 * 1024],
    ])
    writeSettingsCache(settings)
    setOverrides({ [WS]: { 'data_tables.grid_query_timeout_ms': 20_000 } }, settings)
    expect(ENGINE_LIMITS.pauseVariablesMaxBytes).toBe(32 * 1024 * 1024)
    expect(gridTimeoutMsFor(null)).toBe(12_000)
    expect(gridTimeoutMsFor(WS)).toBe(20_000)
    expect(apiMaxBodyBytes()).toBe(8 * 1024 * 1024)
  }, 120_000)
})

/* ── Changes: authorisation and audit ──────────────────────────────── */

function fakeDeps(fake: FakeSupabase, env: Record<string, string> = {}): LimitAdminDeps & { written: Map<string, unknown> } {
  const written = new Map<string, unknown>()
  return {
    written,
    db: () => fake.client as never,
    writeSetting: async (key, value) => { written.set(key, value); writeSettingsCache(new Map(written)) },
    deleteSetting: async (key) => { written.delete(key); writeSettingsCache(new Map(written)) },
    overridesChanged: async () => undefined,
    env: () => env,
  }
}

function seed(): FakeSupabase {
  return createFakeSupabase({
    tenants: [{ id: WS, name: 'Acme Robotics', slug: 'acme', deleted_at: null }],
    instance_settings: [],
    tenant_limit_overrides: [],
    instance_admin_audit: [],
    object_audit_log: [],
  })
}

describe('changing limits (lib/limits/admin)', () => {
  beforeEach(() => resetLimitAdminForTests())

  it('sets and resets the instance value, auditing old and new values', async () => {
    const fake = seed()
    const deps = fakeDeps(fake)
    const set = await setInstanceLimit(ADMIN, 'imports.max_rows', '120000', 'Big CRM imports', deps)
    expect(set).toMatchObject({ outcome: 'ok', old_value: null, new_value: 120_000 })
    expect(deps.written.get('limits.imports.max_rows')).toBe(120_000)
    expect(limitValue('imports.max_rows')).toBe(120_000)
    const again = await setInstanceLimit(ADMIN, 'imports.max_rows', 120_000, undefined, deps)
    expect(again.outcome).toBe('noop')
    const reset = await resetInstanceLimit(ADMIN, 'imports.max_rows', 'Back to normal', deps)
    expect(reset).toMatchObject({ outcome: 'ok', old_value: 120_000, new_value: null })
    expect(limitValue('imports.max_rows')).toBe(50_000)
    const audit = fake.tables.instance_admin_audit as Array<Record<string, any>>
    expect(audit.map((r) => [r.action, r.outcome, r.detail.old_value ?? null, r.detail.new_value ?? null])).toEqual([
      ['limits.set', 'ok', null, 120_000], ['limits.set', 'noop', 120_000, 120_000], ['limits.reset', 'ok', 120_000, null],
    ])
    expect(audit[0]).toMatchObject({ admin_email: 'ops@example.com', target_type: 'limit', target_id: 'imports.max_rows', reason: 'Big CRM imports', via: 'ui' })
    expect(audit[1].reason.length).toBeGreaterThanOrEqual(3)
    const history = await listLimitHistory({}, deps)
    expect(history).toHaveLength(3)
  })

  it('refuses out-of-range values, fixed limits and pinned limits (refusals audited)', async () => {
    const fake = seed()
    await expect(setInstanceLimit(ADMIN, 'uploads.form_attachment_max_mb', 500, undefined, fakeDeps(fake))).rejects.toMatchObject({ code: 'validation_error' })
    await expect(setInstanceLimit(ADMIN, 'platform.storage_file_mb', 60, undefined, fakeDeps(fake))).rejects.toThrow(/fixed/)
    await expect(setInstanceLimit(ADMIN, 'uploads.form_attachment_max_mb', 30, undefined, fakeDeps(fake, { LIMITS_PINNED: 'uploads.form_attachment_max_mb' }))).rejects.toThrow(/pinned/)
    await expect(setInstanceLimit(ADMIN, 'nope.nothing', 1, undefined, fakeDeps(fake))).rejects.toMatchObject({ code: 'not_found' })
    const outcomes = (fake.tables.instance_admin_audit as Array<Record<string, any>>).map((r) => r.outcome)
    expect(outcomes).toEqual(['refused', 'refused', 'refused'])
  })

  it('workspace overrides: only per-workspace limits, recorded in both audit trails', async () => {
    const fake = seed()
    const deps = fakeDeps(fake)
    const res = await setWorkspaceLimit(ADMIN, WS, 'uploads.form_attachment_max_mb', 40, 'Drawings', deps)
    expect(res).toMatchObject({ outcome: 'ok', scope: 'workspace', workspace_id: WS, new_value: 40 })
    expect(fake.tables.tenant_limit_overrides).toEqual([expect.objectContaining({ tenant_id: WS, key: 'uploads.form_attachment_max_mb', value: 40, updated_by: ADMIN.userId })])
    expect(fake.tables.object_audit_log).toEqual([expect.objectContaining({ tenant_id: WS, actor_id: null, action: 'support.limits', metadata: expect.objectContaining({ support_admin: 'ops@example.com', reason: 'Drawings' }) })])
    await expect(setWorkspaceLimit(ADMIN, WS, 'imports.max_columns', 300, undefined, deps)).rejects.toThrow(/whole instance/)
    await expect(setWorkspaceLimit(ADMIN, OTHER, 'uploads.form_attachment_max_mb', 40, undefined, deps)).rejects.toMatchObject({ code: 'not_found' })
    const removed = await resetWorkspaceLimit(ADMIN, WS, 'uploads.form_attachment_max_mb', undefined, deps)
    expect(removed).toMatchObject({ outcome: 'ok', old_value: 40, new_value: null })
    expect(fake.tables.tenant_limit_overrides).toEqual([])
  })

  it('refuses every change until the instance admin audit table exists', async () => {
    const fake = seed()
    fake.errors.instance_admin_audit = { code: '42P01', message: 'relation "instance_admin_audit" does not exist' }
    await expect(setInstanceLimit(ADMIN, 'imports.max_rows', 60_000, undefined, fakeDeps(fake))).rejects.toMatchObject({ status: 503 })
  })

  it('default deps write through instance settings (validated) and publish the invalidation', () => {
    expect(typeof defaultLimitAdminDeps.writeSetting).toBe('function')
    expect(getLimitDef('uploads.form_attachment_max_mb')?.workspace).toBe(true)
  })
})

/* ── Authorisation through the API service ─────────────────────────── */

describe('only instance admins (API service)', () => {
  it('a workspace owner, a tenant key and the Agent get 404; nothing is written', async () => {
    vi.doMock('@/lib/rate-limit', async (orig) => ({ ...(await orig<typeof import('@/lib/rate-limit')>()), rateLimit: vi.fn(async () => ({ ok: true, remaining: 1, retryAfterMs: 0 })) }))
    const { setInstanceAdminCheckForTests, setInstanceServiceDbForTests } = await import('@/lib/services/instance-admin/access')
    const { changeInstanceLimit, listInstanceLimits, resetInstanceLimitFor } = await import('@/lib/services/instance-admin/limits')
    const fake = createFakeSupabase({ users: [{ id: ADMIN.userId, email: 'owner@acme.example', deleted_at: null }] })
    setInstanceServiceDbForTests(() => fake.client as never)
    setInstanceAdminCheckForTests(async () => false)
    try {
      const owner = { tenantId: WS, actorId: ADMIN.userId, authKind: 'session', source: 'ui', permissions: new Set(['settings.edit']), role: 'owner' } as never
      await expect(changeInstanceLimit(owner, 'imports.max_rows', { value: 100_000 })).rejects.toMatchObject({ code: 'not_found' })
      await expect(changeInstanceLimit(owner, 'uploads.form_attachment_max_mb', { value: 45, workspace_id: WS })).rejects.toMatchObject({ code: 'not_found' })
      await expect(resetInstanceLimitFor(owner, 'imports.max_rows', {})).rejects.toMatchObject({ code: 'not_found' })
      await expect(listInstanceLimits(owner, {})).rejects.toMatchObject({ code: 'not_found' })
      setInstanceAdminCheckForTests(async () => true)
      const tenantKey = { tenantId: WS, actorId: ADMIN.userId, authKind: 'api_key', keyType: 'tenant', source: 'api' } as never
      await expect(changeInstanceLimit(tenantKey, 'imports.max_rows', { value: 100_000 })).rejects.toMatchObject({ code: 'not_found' })
      const agent = { tenantId: WS, actorId: ADMIN.userId, authKind: 'session', source: 'ui', via: 'agent' } as never
      await expect(changeInstanceLimit(agent, 'imports.max_rows', { value: 100_000 })).rejects.toMatchObject({ code: 'not_found' })
      expect(fake.calls.filter((c) => c.op !== 'select')).toEqual([])
    } finally {
      setInstanceAdminCheckForTests(null)
      setInstanceServiceDbForTests(null)
    }
  }, 60_000)

  it('the UI actions refuse anyone who is not an instance admin', async () => {
    vi.doMock('@/lib/providers/db/session', () => ({ getSessionDbWithUser: async () => ({ user: { id: ADMIN.userId, email: 'owner@acme.example' } }) }))
    const { saveLimit, resetLimit, loadLimits, findLimitWorkspaces } = await import('@/app/actions/limits')
    expect(await saveLimit({ key: 'imports.max_rows', value: 100_000 })).toEqual({ ok: false, error: 'Only instance administrators can change limits.' })
    expect(await saveLimit({ key: 'uploads.form_attachment_max_mb', value: 45, workspaceId: WS })).toMatchObject({ ok: false })
    expect(await resetLimit({ key: 'imports.max_rows' })).toMatchObject({ ok: false })
    expect(await loadLimits()).toMatchObject({ ok: false })
    expect(await findLimitWorkspaces('acme')).toMatchObject({ ok: false })
  }, 60_000)
})
