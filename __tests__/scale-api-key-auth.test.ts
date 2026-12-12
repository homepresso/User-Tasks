/**
 * Pen test SC-F1 / SC-F2: API keys are looked up by SHA-256 (no bcrypt on the
 * request path), legacy keys are bcrypt-verified once behind a throttle and
 * upgraded, failed attempts are throttled per IP before any lookup, and
 * every credential draws from per-key and per-workspace token buckets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import bcrypt from 'bcryptjs'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

let fake: FakeSupabase
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fake.client }))

import { resetApiKeyLookupStateForTests, validateApiKey } from '@/lib/api-auth'
import { resetCredentialCacheForTests } from '@/lib/api-auth-cache'
import { generateApiKey, hashApiKey, isMissingSha256Column, legacyKeyPrefix, API_KEY_DISPLAY_PREFIX_LENGTH } from '@/lib/api-key-secret'
import { resetMemoryCacheForTests } from '@/lib/providers/cache/memory'
import { legacyKeyChecksRunningForTests } from '@/lib/api-key-throttle'

const TENANT = '0e7d0000-0000-4000-8000-00000000000a'
const LEGACY_KEY = `ut_${'a1'.repeat(32)}`

function keyRow(over: Record<string, unknown>) {
  return { id: 'key-1', tenant_id: TENANT, key_type: 'tenant', user_id: null, permissions: ['workflows.view'], scopes: {}, expires_at: null, created_by: null, is_revoked: false, ...over }
}

const request = (token: string, ip = '203.0.113.7') => new NextRequest('https://app.test/api/v1/me', {
  headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': ip },
})

beforeEach(() => {
  // One fake for the file: lib/api-auth keeps its service client per process.
  fake ??= createFakeSupabase({ api_keys: [], tenants: [{ id: TENANT, deleted_at: null }], instance_settings: [], audit_log: [] })
  fake.tables.api_keys.length = 0
  fake.calls.length = 0
  resetCredentialCacheForTests()
  resetMemoryCacheForTests()
  resetApiKeyLookupStateForTests()
})
afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.LIMIT_API_REQUESTS_PER_KEY_PER_MINUTE
})

describe('API key secrets', () => {
  it('new keys carry a SHA-256 lookup value, a 12-character display prefix and a bcrypt hash', async () => {
    const created = await generateApiKey()
    expect(created.key).toMatch(/^ut_[0-9a-f]{64}$/)
    expect(created.key_prefix).toBe(created.key.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH))
    expect(created.key_prefix).toHaveLength(12)
    expect(created.key_sha256).toBe(hashApiKey(created.key))
    expect(await bcrypt.compare(created.key, created.key_hash)).toBe(true)
    expect(legacyKeyPrefix(created.key)).toHaveLength(8)
  })

  it('recognises the missing-column error of an unmigrated database', () => {
    expect(isMissingSha256Column({ code: '42703', message: 'column api_keys.key_sha256 does not exist' })).toBe(true)
    expect(isMissingSha256Column({ code: 'PGRST204', message: "Could not find the 'key_sha256' column of 'api_keys' in the schema cache" })).toBe(true)
    expect(isMissingSha256Column({ message: 'connect ECONNREFUSED' })).toBe(false)
  })
})

describe('validateApiKey: SHA-256 lookup', () => {
  it('validates a current key without any bcrypt compare', async () => {
    const created = await generateApiKey()
    fake.tables.api_keys.push(keyRow({ key_prefix: created.key_prefix, key_hash: created.key_hash, key_sha256: created.key_sha256 }))
    const compare = vi.spyOn(bcrypt, 'compare')
    const result = await validateApiKey(request(created.key))
    expect(result.success).toBe(true)
    expect(compare).not.toHaveBeenCalled()
  })

  it('verifies a legacy key with one bcrypt compare, then upgrades it so the next validation needs none', async () => {
    fake.tables.api_keys.push(keyRow({ key_prefix: LEGACY_KEY.slice(0, 8), key_hash: await bcrypt.hash(LEGACY_KEY, 4) }))
    const compare = vi.spyOn(bcrypt, 'compare')
    expect((await validateApiKey(request(LEGACY_KEY))).success).toBe(true)
    expect(compare).toHaveBeenCalledTimes(1)
    expect(fake.tables.api_keys[0].key_sha256).toBe(hashApiKey(LEGACY_KEY))

    resetCredentialCacheForTests()
    expect((await validateApiKey(request(LEGACY_KEY))).success).toBe(true)
    expect(compare).toHaveBeenCalledTimes(1)
    expect(legacyKeyChecksRunningForTests()).toBe(0)
  })

  it('a legacy key upgraded by a concurrent first use is accepted, not a spurious 401 (pen test V-9)', async () => {
    fake.tables.api_keys.push(keyRow({ key_prefix: LEGACY_KEY.slice(0, 8), key_hash: await bcrypt.hash(LEGACY_KEY, 4) }))
    // Another request upgrades the key between this one's SHA-256 miss and its legacy lookup.
    let selects = 0
    const push = fake.calls.push.bind(fake.calls)
    fake.calls.push = (...items: any[]) => {
      for (const c of items) if (c.table === 'api_keys' && c.op === 'select' && ++selects === 2) fake.tables.api_keys[0].key_sha256 = hashApiKey(LEGACY_KEY)
      return push(...items)
    }
    try {
      const audits = fake.tables.audit_log.length
      const result = await validateApiKey(request(LEGACY_KEY, '203.0.113.99'))
      expect(result.success).toBe(true)
      expect(fake.tables.audit_log.length).toBe(audits)
    } finally {
      fake.calls.push = push
    }
  })

  it('a wrong secret on a current key is rejected without bcrypt', async () => {
    const created = await generateApiKey()
    fake.tables.api_keys.push(keyRow({ key_prefix: created.key_prefix, key_hash: created.key_hash, key_sha256: created.key_sha256 }))
    const compare = vi.spyOn(bcrypt, 'compare')
    const wrong = `${created.key.slice(0, 12)}${'0'.repeat(created.key.length - 12)}`
    const result = await validateApiKey(request(wrong))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.response.status).toBe(401)
    expect(compare).not.toHaveBeenCalled()
  })
})

describe('validateApiKey: throttles before bcrypt', () => {
  it('caps bcrypt checks per legacy prefix (429 before the compare, whatever the IP)', async () => {
    fake.tables.api_keys.push(keyRow({ key_prefix: LEGACY_KEY.slice(0, 8), key_hash: await bcrypt.hash(LEGACY_KEY, 4) }))
    const compare = vi.spyOn(bcrypt, 'compare')
    const wrong = `${LEGACY_KEY.slice(0, 8)}${'0'.repeat(59)}`
    const statuses: number[] = []
    for (let i = 0; i < 14; i++) {
      // A fresh IP each time: only the per-prefix budget (10 a minute) applies.
      const result = await validateApiKey(request(wrong, `198.51.100.${i + 1}`))
      statuses.push(result.success ? 200 : result.response.status)
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true)
    expect(statuses.slice(10).every((s) => s === 429)).toBe(true)
    expect(compare).toHaveBeenCalledTimes(10)
  })

  it('blocks an IP after too many failures: 429 with Retry-After and no further lookups', async () => {
    const before = () => fake.count('api_keys', 'select')
    let last: Awaited<ReturnType<typeof validateApiKey>> | null = null
    for (let i = 0; i < 61; i++) last = await validateApiKey(request(`ut_${String(i).padStart(64, '0')}`))
    expect(last && !last.success && last.response.status).toBe(401)
    const lookups = before()
    const blocked = await validateApiKey(request(`ut_${'f'.repeat(64)}`))
    expect(blocked.success).toBe(false)
    if (blocked.success) return
    expect(blocked.response.status).toBe(429)
    expect(Number(blocked.response.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(before()).toBe(lookups)
    // Another IP is unaffected.
    const other = await validateApiKey(request(`ut_${'e'.repeat(64)}`, '192.0.2.99'))
    expect(!other.success && other.response.status).toBe(401)
  })

  it('works before the key_sha256 migration: legacy bcrypt path, no upgrade write', async () => {
    fake.tables.api_keys.push(keyRow({ key_prefix: LEGACY_KEY.slice(0, 8), key_hash: await bcrypt.hash(LEGACY_KEY, 4) }))
    // The first (SHA-256) lookup fails like a database without the column.
    const realFrom = fake.client.from.bind(fake.client)
    let first = true
    ;(fake.client as unknown as { from: (t: string) => unknown }).from = (table: string) => {
      const builder = realFrom(table) as unknown as Record<string, (...args: unknown[]) => unknown>
      if (table !== 'api_keys' || !first) return builder
      first = false
      const failing: Record<string, unknown> = {}
      for (const name of ['select', 'eq', 'limit', 'is']) failing[name] = () => failing
      failing.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code: '42703', message: 'column api_keys.key_sha256 does not exist' } }).then(resolve)
      return failing
    }
    try {
      expect((await validateApiKey(request(LEGACY_KEY))).success).toBe(true)
      expect(fake.tables.api_keys[0].key_sha256).toBeUndefined()
    } finally {
      ;(fake.client as unknown as { from: unknown }).from = realFrom
    }
  })
})

describe('validateApiKey: per-key request bucket', () => {
  it('answers 429 with Retry-After once the key bucket is empty', async () => {
    process.env.LIMIT_API_REQUESTS_PER_KEY_PER_MINUTE = '60' // 1/s, 20-request burst
    const created = await generateApiKey()
    fake.tables.api_keys.push(keyRow({ key_prefix: created.key_prefix, key_hash: created.key_hash, key_sha256: created.key_sha256 }))
    const statuses: number[] = []
    for (let i = 0; i < 22; i++) {
      const result = await validateApiKey(request(created.key))
      statuses.push(result.success ? 200 : result.response.status)
      if (!result.success && result.response.status === 429) {
        expect(Number(result.response.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
        expect((await result.response.json()).code).toBe('rate_limited')
      }
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(20)
    expect(statuses.slice(20)).toEqual([429, 429])
  })
})
