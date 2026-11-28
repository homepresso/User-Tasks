/**
 * A run always ends, and never runs untracked (2026-11-27 final reliability
 * review; the same scenarios against a real database are in
 * run-durability-db.test.ts):
 *
 * - PostgreSQL refuses the NUL character in jsonb / text. A step output or
 *   variable carrying one (a response body, a decoded file) made the run's
 *   final write fail: the run stayed `running` for ever and its queue job
 *   was retried, running the whole workflow again each time.
 * - When the final write fails for any other reason the outcome is still
 *   recorded (without the step results).
 * - A run whose row cannot be created does not execute its steps.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const createClientMock = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: createClientMock }))

import type { SupabaseClient } from '@supabase/supabase-js'
import { executeWorkflow } from '@/lib/workflow-engine'
import { isNulCharacterError, withoutNulCharacters } from '@/lib/truncate'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows / chained builders */

const TENANT = '0e6d0000-0000-4000-8000-00000000000a'
const WF = '0e6d0000-0000-4000-8000-0000000000a1'

const nodes = [
  { id: 'start', type: 'manual', label: 'Start', config: {} },
  // "A", NUL, "B"
  { id: 'nul', type: 'set_variable', label: 'Decode', config: { name: 'raw', expression: '{{=BASE64_DECODE("QQBC")}}' } },
  { id: 'after', type: 'set_variable', label: 'After', config: { name: 'done', expression: 'yes' } },
]
const edges = [
  { id: 'e1', source: 'start', target: 'nul' },
  { id: 'e2', source: 'nul', target: 'after' },
]

/** A builder that answers every chained call with `error`. */
function refusing(error: { message: string; code?: string }) {
  const result = { data: null, error }
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then') return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject)
      if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(result)
      return () => api
    },
  })
  return api
}

/**
 * The fake client with a database's refusals: `refuse(table, op, payload)`
 * returns the error a write gets, or null to let it through.
 */
function withRefusals(
  fake: FakeSupabase,
  refuse: (table: string, op: 'insert' | 'update', payload: unknown) => { message: string; code?: string } | null,
): SupabaseClient {
  return {
    ...(fake.client as any),
    from(table: string) {
      const builder = (fake.client as any).from(table)
      return new Proxy(builder, {
        get(target, prop, receiver) {
          if (prop !== 'insert' && prop !== 'update') return Reflect.get(target, prop, receiver)
          return (payload: unknown) => {
            const error = refuse(table, prop, payload)
            return error ? refusing(error) : target[prop](payload)
          }
        },
      })
    },
  } as SupabaseClient
}

const NUL_ERROR = { message: 'unsupported Unicode escape sequence', code: '22P05' }
const refuseNul = (_table: string, _op: string, payload: unknown) => (JSON.stringify(payload).includes('\\u0000') ? NUL_ERROR : null)

function seeded() {
  return createFakeSupabase({
    workflows: [{ id: WF, tenant_id: TENANT, name: 'Durable', trigger_type: 'manual', nodes, edges, run_count: 0, published_version_id: null }],
  })
}

describe('NUL characters', () => {
  it('withoutNulCharacters removes them from strings and keys, and returns the same value when there are none', () => {
    const clean = { a: 'x', b: [1, 'y', { c: null }] }
    expect(withoutNulCharacters(clean)).toBe(clean)
    const at = new Date()
    expect(withoutNulCharacters({ 'k\u0000': 'A\u0000B', list: ['\u0000', { deep: 'c\u0000' }], at, n: 1 })).toEqual({ k: 'AB', list: ['', { deep: 'c' }], at, n: 1 })
    // A literal backslash-u sequence is text, not a NUL.
    expect(withoutNulCharacters('\\u0000')).toBe('\\u0000')
  })

  it('isNulCharacterError recognises the database refusals', () => {
    expect(isNulCharacterError(NUL_ERROR)).toBe(true)
    expect(isNulCharacterError({ message: 'invalid byte sequence for encoding "UTF8": 0x00' })).toBe(true)
    expect(isNulCharacterError({ message: 'duplicate key value violates unique constraint' })).toBe(false)
    expect(isNulCharacterError(null)).toBe(false)
  })
})

describe('a run always ends', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test'
    createClientMock.mockReset()
    createClientMock.mockImplementation(() => { throw new Error('engine must reuse the caller\'s client') })
  })

  it('a step output with a NUL character is stored without it; the run completes', async () => {
    const fake = seeded()
    const result = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase: withRefusals(fake, refuseNul) })
    expect(result.status).toBe('completed')
    const run = fake.tables.workflow_runs[0] as Record<string, any>
    expect(run.status).toBe('completed')
    expect(run.node_results.nul.output.value).toBe('AB')
    expect(run.node_results.after.status).toBe('success')
    // The run itself kept the real value.
    expect((result.node_results.nul.output as { value: string }).value).toBe('A\u0000B')
  })

  it('start variables with a NUL character still get a run row', async () => {
    const fake = seeded()
    const result = await executeWorkflow(WF, undefined, false, { note: 'a\u0000b' }, undefined, undefined, undefined, { supabase: withRefusals(fake, refuseNul) })
    expect(result.status).toBe('completed')
    expect(result.run_id).toBeTruthy()
    expect(fake.tables.workflow_runs).toHaveLength(1)
  })

  it('when the results cannot be saved at all, the outcome is still recorded (the run is not left running)', async () => {
    const fake = seeded()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const supabase = withRefusals(fake, (table, op, payload) =>
      table === 'workflow_runs' && op === 'update' && (payload as Record<string, unknown>).node_results
        ? { message: 'row is too big: size 9000, maximum size 8160', code: '54000' }
        : null)
    const result = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase })
    error.mockRestore()
    expect(result.status).toBe('completed')
    const run = fake.tables.workflow_runs[0] as Record<string, any>
    expect(run.status).toBe('completed')
    expect(run.completed_at).toBeTruthy()
    expect(run.error).toMatch(/step results could not be saved: .*row is too big/)
  })

  it('a run whose row cannot be created does not execute its steps', async () => {
    const fake = seeded()
    const started: string[] = []
    const supabase = withRefusals(fake, (table, op) =>
      table === 'workflow_runs' && op === 'insert'
        ? { message: 'insert or update on table "workflow_runs" violates foreign key constraint "workflow_runs_task_id_fkey"', code: '23503' }
        : null)
    await expect(
      executeWorkflow(WF, undefined, false, {}, (e) => { if (e.type === 'node_start') started.push(String(e.node_id)) }, undefined, undefined, { supabase }),
    ).rejects.toThrow(/Could not create the workflow run: .*workflow_runs_task_id_fkey/)
    expect(started).toEqual([])
    expect(fake.tables.workflow_runs ?? []).toHaveLength(0)
  })
})
