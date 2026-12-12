import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Parameter resolution at the entry points: table references read as the
 * CALLER (the services' own permission checks decide), files authorised for
 * the caller, nobody → references refused, workflow values trusted like step
 * Files, queued runs store inline files and pass them by reference.
 */

const queryRows = vi.fn()
const getRow = vi.fn()
const getTableViews = vi.fn()
const loadFormFile = vi.fn()
const authorizeFileDownload = vi.fn()
const storeWorkflowFile = vi.fn()
const memberPermissions = vi.fn()

vi.mock('@/lib/services/data-tables', () => ({ queryRows: (...a: unknown[]) => queryRows(...a), getRow: (...a: unknown[]) => getRow(...a) }))
vi.mock('@/lib/services/data-table-views', () => ({ getTableViews: (...a: unknown[]) => getTableViews(...a) }))
vi.mock('@/lib/services/form-files', () => ({ loadFormFile: (...a: unknown[]) => loadFormFile(...a), authorizeFileDownload: (...a: unknown[]) => authorizeFileDownload(...a) }))
vi.mock('@/lib/storage/files', () => ({ storeWorkflowFile: (...a: unknown[]) => storeWorkflowFile(...a) }))
vi.mock('@/lib/services/object-access', () => ({ memberPermissions: (...a: unknown[]) => memberPermissions(...a) }))

import { ServiceError } from '@/lib/services/context'
import { AgentParameterError } from '@/lib/agents/parameters'
import { personContext, prepareAgentParameters, preparedForJob, preparedFromJson } from '@/lib/agents/parameter-resolve'

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TABLE = '11111111-1111-4111-8111-111111111111'
const ROW = '22222222-2222-4222-8222-222222222222'
const FILE = '33333333-3333-4333-8333-333333333333'
const db = {} as any

const agent = (parameters: unknown[]) => ({ output_config: { variables: [], parameters } })
const callerCtx = { tenantId: TENANT, actorId: USER, permissions: new Set(['data.view']) } as any
const caller = { ctx: callerCtx, source: 'external' as const }

async function errorsOf(p: Promise<unknown>) {
  try { await p } catch (e) { if (e instanceof AgentParameterError) return { status: e.status, errors: e.errors }; throw e }
  throw new Error('expected an AgentParameterError')
}

beforeEach(() => { vi.clearAllMocks() })

describe('prepareAgentParameters', () => {
  it('old agents passed nothing: null (the run is unchanged)', async () => {
    expect(await prepareAgentParameters(db, { output_config: { variables: [] } }, undefined, caller)).toBeNull()
    expect(await prepareAgentParameters(db, { output_config: {} }, {}, caller)).toBeNull()
  })

  it('an agent without parameters refuses passed ones', async () => {
    const r = await errorsOf(prepareAgentParameters(db, { output_config: {} }, { x: 1 }, caller))
    expect(r.errors[0].message).toMatch(/takes no parameters/)
  })

  it('collections by reference are read as the caller (with the view\'s columns), capped by max_items', async () => {
    getTableViews.mockResolvedValue({ views: [{ id: 'v1', columns: [{ key: 'sku' }, { key: 'qty' }] }] })
    queryRows.mockResolvedValueOnce({ rows: [{ id: 'r1', data: { sku: 'A', qty: 1, cost: 9 } }, { id: 'r2', data: { sku: 'B', qty: 2, cost: 9 } }], total: 2 })
    const prepared = await prepareAgentParameters(db, agent([{ name: 'lines', type: 'collection', max_items: 5 }]), { lines: { table_id: TABLE, view_id: 'v1', search: 'A' } }, caller)
    expect(prepared!.values.lines).toEqual([{ id: 'r1', sku: 'A', qty: 1 }, { id: 'r2', sku: 'B', qty: 2 }])
    expect(queryRows).toHaveBeenCalledWith(callerCtx, TABLE, { search: 'A' }, { limit: 5, offset: 0 })
  })

  it('records are read with getRow as the caller', async () => {
    getRow.mockResolvedValue({ id: ROW, data: { amount: 120 } })
    const prepared = await prepareAgentParameters(db, agent([{ name: 'claim', type: 'record', table_id: TABLE }]), { claim: ROW }, caller)
    expect(prepared!.values.claim).toEqual({ id: ROW, amount: 120 })
    expect(getRow).toHaveBeenCalledWith(callerCtx, TABLE, ROW)
  })

  it('a table the caller can\'t read reads as not found (restricted tables are not revealed)', async () => {
    queryRows.mockRejectedValue(ServiceError.forbidden('no'))
    const r = await errorsOf(prepareAgentParameters(db, agent([{ name: 'lines', type: 'collection' }]), { lines: { table_id: TABLE } }, caller))
    expect(r.status).toBe(403)
    expect(r.errors[0].message).toMatch(/was not found, or you can't read it/)
  })

  it('no person (tenant key, schedule): references are refused, rows themselves are fine', async () => {
    const nobody = { ctx: { tenantId: TENANT, actorId: null, permissions: new Set(['data.view']) } as any, source: 'external' as const }
    const r = await errorsOf(prepareAgentParameters(db, agent([{ name: 'lines', type: 'collection' }]), { lines: { table_id: TABLE } }, nobody))
    expect(r.errors[0].message).toMatch(/needs a person/)
    expect(queryRows).not.toHaveBeenCalled()
    const ok = await prepareAgentParameters(db, agent([{ name: 'lines', type: 'collection' }]), { lines: [{ a: 1 }] }, nobody)
    expect(ok!.values.lines).toEqual([{ a: 1 }])
  })

  it('file ids must be files the caller may open', async () => {
    loadFormFile.mockResolvedValue({ id: FILE, name: 'invoice.pdf', mime_type: 'application/pdf', size: 10 })
    authorizeFileDownload.mockResolvedValueOnce(true)
    const prepared = await prepareAgentParameters(db, agent([{ name: 'invoice', type: 'file' }]), { invoice: FILE }, caller)
    expect(prepared!.values.invoice).toEqual({ id: FILE, name: 'invoice.pdf', mime_type: 'application/pdf', size: 10 })
    authorizeFileDownload.mockResolvedValueOnce(false)
    const r = await errorsOf(prepareAgentParameters(db, agent([{ name: 'invoice', type: 'file' }]), { invoice: `/attachments/${FILE}` }, caller))
    expect(r.status).toBe(404)
  })

  it('storage references are refused from outside a workflow, allowed from one', async () => {
    const ref = { name: 'a.pdf', url: 'storage://tenant/a.pdf' }
    const r = await errorsOf(prepareAgentParameters(db, agent([{ name: 'invoice', type: 'file' }]), { invoice: ref }, caller))
    expect(r.errors[0].message).toMatch(/other storage references are not accepted/)
    const wf = await prepareAgentParameters(db, agent([{ name: 'invoice', type: 'file' }]), { invoice: ref }, { ctx: null, source: 'workflow' })
    expect(wf!.values.invoice).toEqual(ref)
  })

  it('queued runs store inline files and keep them by reference', async () => {
    storeWorkflowFile.mockResolvedValue({ url: 'storage://t/x.txt', path: 't/x.txt' })
    const inline = { name: 'notes.txt', mime_type: 'text/plain', content_base64: Buffer.from('hello').toString('base64') }
    const prepared = await prepareAgentParameters(db, agent([{ name: 'notes', type: 'file' }]), { notes: inline }, { ...caller, storeInlineFiles: true })
    expect(prepared!.values.notes).toEqual({ name: 'notes.txt', mime_type: 'text/plain', size: 5, url: 'storage://t/x.txt', path: 't/x.txt' })
    const job = preparedForJob(prepared)
    expect(JSON.stringify(job)).not.toContain(inline.content_base64)
    expect(preparedFromJson(JSON.parse(JSON.stringify(job)), agent([]))!.specs[0].name).toBe('notes')
  })

  it('workflow callers build their context only when a reference needs it', async () => {
    const resolveCtx = vi.fn(async () => callerCtx)
    await prepareAgentParameters(db, agent([{ name: 'customer', type: 'string' }]), { customer: 'Acme' }, { ctx: null, resolveCtx, source: 'workflow' })
    expect(resolveCtx).not.toHaveBeenCalled()
    getRow.mockResolvedValue({ id: ROW, data: {} })
    await prepareAgentParameters(db, agent([{ name: 'claim', type: 'record', table_id: TABLE }]), { claim: ROW }, { ctx: null, resolveCtx, source: 'workflow' })
    expect(resolveCtx).toHaveBeenCalledTimes(1)
  })
})

describe('personContext', () => {
  it('a member\'s permissions (intersected with a credential ceiling); nobody for non-members', async () => {
    memberPermissions.mockResolvedValueOnce(new Set(['data.view', 'agents.view']))
    const ctx = await personContext(db, TENANT, USER, { permissions: ['data.view'], tableIds: [TABLE] })
    expect([...ctx!.permissions!]).toEqual(['data.view'])
    expect((ctx as any).resourceScopes.table_ids).toEqual([TABLE])
    memberPermissions.mockResolvedValueOnce(null)
    expect(await personContext(db, TENANT, USER)).toBeNull()
    expect(await personContext(db, TENANT, 'not-a-uuid')).toBeNull()
  })
})
