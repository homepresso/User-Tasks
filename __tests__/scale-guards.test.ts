/**
 * Pen test scale fixes (SC-F2 … SC-F10): the reusable guards.
 *  - token buckets (cache store `take`), concurrency slots (event streams);
 *  - cloud mode never defaults the cache store to per-instance memory;
 *  - database request timeout → DbTimeoutError → 503 + Retry-After;
 *  - `/` static unless the request needs the dynamic gate;
 *  - queue jobs-in-progress cap per workspace;
 *  - dependency scans by JSON containment, schedule sweep without drafts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { z } from 'zod'

vi.mock('@/lib/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-auth')>()
  return { ...actual, validateApiKey: vi.fn() }
})
const kickMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: kickMock }))

import { validateApiKey, type ApiKeySuccessResult } from '@/lib/api-auth'
import { apiRoute } from '@/lib/api/route'
import { defineEndpoint } from '@/lib/api-schemas/registry'
import { takeFromBuckets } from '@/lib/providers/cache/types'
import { createMemoryCacheStore, resetMemoryCacheForTests } from '@/lib/providers/cache/memory'
import { bucketFor } from '@/lib/api-request-limit'
import { acquireSlots } from '@/lib/concurrency-slots'
import { defaultProviderId, resolveInstanceConfig } from '@/lib/config/index'
import { DbTimeoutError, isDbTimeoutError, timeoutFetch } from '@/lib/providers/db/timeout-fetch'
import { landingNeedsGate } from '@/lib/landing-gate'
import { automaticJobsPerWorkspace, jobsPerWorkspaceCap } from '@/lib/workflow-queue-processor'
import { workflowsUsing } from '@/lib/services/ui-reads/governance'
import { processScheduledWorkflows, resetScheduleConfigCacheForTests } from '@/lib/jobs/schedules'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- stubs */

const ENV_KEYS = ['DEPLOYMENT_MODE', 'CACHE_REDIS_URL', 'CACHE_PROVIDER', 'DB_REQUEST_TIMEOUT_MS', 'LIMIT_WORKFLOWS_MAX_JOBS_PER_WORKSPACE']
const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  resetMemoryCacheForTests()
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  vi.useRealTimers()
})

describe('token buckets', () => {
  it('allow the burst, refuse past it with the wait for one token, refill over time, all-or-nothing', () => {
    const states = new Map<string, { tokens: number; at: number }>()
    const buckets = [{ key: 'k', capacity: 3, refillPerSec: 1 }, { key: 'w', capacity: 10, refillPerSec: 1 }]
    for (let i = 0; i < 3; i++) expect(takeFromBuckets(states, buckets, 1, 0).ok).toBe(true)
    const refused = takeFromBuckets(states, buckets, 1, 0)
    expect(refused).toMatchObject({ ok: false, limitedIndex: 0, retryAfterMs: 1000 })
    // Nothing was taken from the workspace bucket on the refusal.
    expect(states.get('w')!.tokens).toBe(7)
    expect(takeFromBuckets(states, buckets, 1, 1000).ok).toBe(true)
  })

  it('size: 10 seconds of the rate, at least 20', () => {
    expect(bucketFor('x', 1200)).toMatchObject({ refillPerSec: 20, capacity: 200 })
    expect(bucketFor('x', 60)).toMatchObject({ refillPerSec: 1, capacity: 20 })
  })

  it('the memory store implements take', async () => {
    const store = createMemoryCacheStore()
    const bucket = [{ key: 'm', capacity: 2, refillPerSec: 0.001 }]
    expect((await store.take!(bucket)).ok).toBe(true)
    expect((await store.take!(bucket)).ok).toBe(true)
    expect((await store.take!(bucket)).ok).toBe(false)
  })
})

describe('concurrency slots', () => {
  it('cap each scope, are all-or-nothing, and free on release', async () => {
    const a = await acquireSlots([{ name: 't:key', max: 2 }, { name: 't:ws', max: 3 }], 60_000)
    const b = await acquireSlots([{ name: 't:key', max: 2 }, { name: 't:ws', max: 3 }], 60_000)
    expect(a.ok && b.ok).toBe(true)
    const c = await acquireSlots([{ name: 't:key', max: 2 }, { name: 't:ws', max: 3 }], 60_000)
    expect(c).toMatchObject({ ok: false, scope: { name: 't:key' } })
    // c took no workspace slot: another key still fits.
    const other = await acquireSlots([{ name: 't:key2', max: 2 }, { name: 't:ws', max: 3 }], 60_000)
    expect(other.ok).toBe(true)
    const full = await acquireSlots([{ name: 't:key3', max: 2 }, { name: 't:ws', max: 3 }], 60_000)
    expect(full).toMatchObject({ ok: false, scope: { name: 't:ws' } })
    if (a.ok) await a.lease.release()
    expect((await acquireSlots([{ name: 't:key', max: 2 }, { name: 't:ws', max: 3 }], 60_000)).ok).toBe(true)
  })

  it('a crashed holder frees its slot when the TTL lapses; renew keeps a live one', async () => {
    const held = await acquireSlots([{ name: 't:ttl', max: 1 }], 50)
    expect(held.ok).toBe(true)
    expect((await acquireSlots([{ name: 't:ttl', max: 1 }], 50)).ok).toBe(false)
    await new Promise((r) => setTimeout(r, 70))
    expect((await acquireSlots([{ name: 't:ttl', max: 1 }], 60_000)).ok).toBe(true)
  })
})

describe('cache store default (shared in every deployment)', () => {
  const nodeEnv = process.env.NODE_ENV
  afterEach(() => { (process.env as Record<string, string | undefined>).NODE_ENV = nodeEnv })
  const setNodeEnv = (value: string) => { (process.env as Record<string, string | undefined>).NODE_ENV = value }

  it('self-hosted production: postgres, or redis with CACHE_REDIS_URL; CACHE_PROVIDER still wins', () => {
    delete process.env.CACHE_PROVIDER
    delete process.env.CACHE_REDIS_URL
    process.env.DEPLOYMENT_MODE = 'self_hosted'
    setNodeEnv('production')
    expect(defaultProviderId('cache')).toBe('postgres')
    expect(resolveInstanceConfig(new Map()).providers.cache.id).toBe('postgres')
    process.env.CACHE_REDIS_URL = 'redis://valkey:6379'
    expect(defaultProviderId('cache')).toBe('redis')
    process.env.CACHE_PROVIDER = 'memory'
    expect(resolveInstanceConfig(new Map()).providers.cache.id).toBe('memory')
    delete process.env.CACHE_PROVIDER
    delete process.env.CACHE_REDIS_URL
  })

  it('a lone dev server or the tests keep memory; cloud (the trial) never does', () => {
    delete process.env.CACHE_PROVIDER
    delete process.env.CACHE_REDIS_URL
    process.env.DEPLOYMENT_MODE = 'self_hosted'
    setNodeEnv('development')
    expect(defaultProviderId('cache')).toBe('memory')
    setNodeEnv('test')
    expect(defaultProviderId('cache')).toBe('memory')
    process.env.DEPLOYMENT_MODE = 'cloud'
    expect(defaultProviderId('cache')).toBe('postgres')
    process.env.DEPLOYMENT_MODE = 'self_hosted'
  })
})

describe('database request timeout', () => {
  it('aborts a request the database never answers with a DbTimeoutError', async () => {
    const hung = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))
    const started = Date.now()
    await expect(timeoutFetch(30, hung as unknown as typeof fetch)('http://db.test/rest/v1/x')).rejects.toBeInstanceOf(DbTimeoutError)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('releases the caller even when the fetch ignores the signal', async () => {
    const deaf = () => new Promise<Response>(() => undefined)
    await expect(timeoutFetch(20, deaf as unknown as typeof fetch)('http://db.test')).rejects.toBeInstanceOf(DbTimeoutError)
  })

  it('0 turns the timeout off; a caller abort stays an abort', async () => {
    const base = vi.fn(async () => new Response('ok')) as unknown as typeof fetch
    expect(timeoutFetch(0, base)).toBe(base)
    const controller = new AbortController()
    const hung = (_: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
    const pending = timeoutFetch(5_000, hung as unknown as typeof fetch)('http://db.test', { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('recognises the timeout as supabase-js and the services pass it on', () => {
    expect(isDbTimeoutError(new DbTimeoutError(10))).toBe(true)
    expect(isDbTimeoutError({ message: 'DbTimeoutError: Database request timed out after 10000 ms', code: '' })).toBe(true)
    expect(isDbTimeoutError(new Error('x', { cause: new Error('DbTimeoutError: Database request timed out after 1 ms') }))).toBe(true)
    expect(isDbTimeoutError(new Error('duplicate key'))).toBe(false)
  })

  it('apiRoute answers a timed-out database call 503 with Retry-After', async () => {
    vi.mocked(validateApiKey).mockResolvedValue({
      success: true, tenantId: 't', keyId: 'k', keyType: 'tenant', createdBy: null, actingUserId: null,
      scopes: { workflow_ids: [], table_ids: [] }, permissions: [], supabase: {} as any, authKind: 'api_key',
    } as ApiKeySuccessResult)
    const endpoint = defineEndpoint({ method: 'GET', path: '/slow', operationId: 'slowThing', tags: ['Test'], summary: 'Slow', permission: null, response: z.object({}) })
    const route = apiRoute(endpoint, async () => { throw new Error('DbTimeoutError: Database request timed out after 10000 ms') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const res = await route(new NextRequest('https://app.test/api/v1/slow', { headers: { authorization: 'Bearer x' } }))
    warn.mockRestore()
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('5')
    expect((await res.json()).code).toBe('unavailable')
  })
})

describe('landing page gate', () => {
  const base = { pathname: '/', cloud: true, hostKind: 'apex', hasSessionCookie: false }
  it('signed-out visitors on the cloud apex get the static page', () => {
    expect(landingNeedsGate(base)).toBe(false)
    expect(landingNeedsGate({ ...base, hostKind: 'none' })).toBe(false)
  })
  it('a session cookie, a workspace address or self-hosted mode go to the dynamic gate', () => {
    expect(landingNeedsGate({ ...base, hasSessionCookie: true })).toBe(true)
    expect(landingNeedsGate({ ...base, hostKind: 'workspace' })).toBe(true)
    expect(landingNeedsGate({ ...base, hostKind: 'invalid' })).toBe(true)
    expect(landingNeedsGate({ ...base, cloud: false })).toBe(true)
  })
  it('only `/` is gated', () => {
    expect(landingNeedsGate({ ...base, pathname: '/login', hasSessionCookie: true })).toBe(false)
  })
})

describe('jobs in progress per workspace', () => {
  it('0 = automatic: no cap with one workspace, half the concurrency (at least 2) with more; a set value wins', () => {
    delete process.env.LIMIT_WORKFLOWS_MAX_JOBS_PER_WORKSPACE
    delete process.env.WORKFLOW_CONCURRENCY
    expect(jobsPerWorkspaceCap(1)).toBe(0)
    expect(jobsPerWorkspaceCap(0)).toBe(0)
    expect(jobsPerWorkspaceCap(2)).toBe(3) // WORKFLOW_CONCURRENCY default 5
    expect(automaticJobsPerWorkspace(2)).toBe(2)
    expect(automaticJobsPerWorkspace(1)).toBe(2)
    expect(automaticJobsPerWorkspace(10)).toBe(5)
    process.env.LIMIT_WORKFLOWS_MAX_JOBS_PER_WORKSPACE = '7'
    expect(jobsPerWorkspaceCap(1)).toBe(7)
    expect(jobsPerWorkspaceCap(2)).toBe(7)
    delete process.env.LIMIT_WORKFLOWS_MAX_JOBS_PER_WORKSPACE
  })
})

describe('dependency scans', () => {
  it('ask the database for a JSON containment match instead of reading every workflow\'s nodes', async () => {
    const filters: string[] = []
    const selects: string[] = []
    const db = {
      from: () => {
        const q: any = {
          select: (cols: string) => { selects.push(cols); return q },
          or: (f: string) => { filters.push(f); return q },
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [{ id: 'w1', name: 'A' }, { id: 'w1', name: 'A' }], error: null }).then(resolve),
        }
        return q
      },
    }
    const out = await workflowsUsing(db, ['tableId', 'table_id'], ['0e7d0000-0000-4000-8000-000000000001'])
    expect(out).toEqual([{ id: 'w1', name: 'A' }])
    expect(selects).toEqual(['id, name'])
    expect(filters[0]).toBe('nodes.cs."[{\\"config\\":{\\"tableId\\":\\"0e7d0000-0000-4000-8000-000000000001\\"}}]",nodes.cs."[{\\"config\\":{\\"table_id\\":\\"0e7d0000-0000-4000-8000-000000000001\\"}}]"')
  })
})

describe('schedule sweep reads', () => {
  const TENANT = '0e7d0000-0000-4000-8000-00000000000a'
  it('lists workflows without draft nodes and reads each published version once per process', async () => {
    resetScheduleConfigCacheForTests()
    const fake = createFakeSupabase({
      workflows: [{ id: 'w1', tenant_id: TENANT, name: 'Nightly', trigger_type: 'schedule', is_active: true, published_version_id: 'v1', schedule_last_fired_at: '2030-01-01T10:00:00.000Z', nodes: [] }],
      workflow_versions: [{ id: 'v1', nodes: [{ id: 't', type: 'schedule', config: { schedule_mode: 'every_minutes', interval_minutes: 1 } }] }],
    })
    fake.rpcs.enqueue_workflow = () => ({ data: 'job-1' })
    const first = await processScheduledWorkflows({ supabase: fake.client, now: new Date('2030-01-01T10:01:30Z') })
    expect(first.fired).toBe(1)
    const listing = fake.calls.find((c) => c.table === 'workflows' && c.op === 'select')
    expect(listing?.columns).not.toMatch(/\bnodes\b/)
    expect(fake.count('workflow_versions', 'select')).toBe(1)
    await processScheduledWorkflows({ supabase: fake.client, now: new Date('2030-01-01T10:02:30Z') })
    expect(fake.count('workflow_versions', 'select')).toBe(1)
  })
})
