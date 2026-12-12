import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { _resetOptimisticCache, applyOptimistic, invalidateSources, pendingOptimistic, registerWidgetSources, sourcesOf } from '@/components/apps/optimistic-cache'
import { _resetTray, APP_RUN_FINISHED_EVENT, pageMounted, trackBackgroundRun, trayDeps } from '@/components/apps/action-tray'
import { wantsFresh } from '@/components/apps/widgets/fresh'
import type { OptimisticOp } from '@/lib/apps/optimistic'

const key = (page: string, widget: string, filters: unknown = {}) => ['apps', 'widget', 'app-1', page, widget, filters, null, null, null]
const grid = (status = 'active') => ({ type: 'data_grid', rows: [{ id: 'u1', data: { _id: 'u1', status } }, { id: 'u2', data: { _id: 'u2', status: 'active' } }], total: 2 })
const ban: OptimisticOp = { kind: 'update', widget: 'users', key: 'u1', key_field: null, set: { status: 'banned' } }
const flush = () => new Promise((r) => setTimeout(r, 0))

let client: QueryClient
beforeEach(() => { client = new QueryClient(); _resetOptimisticCache(); _resetTray() })

describe('optimistic changes in the widget cache', () => {
  it('apply to every cached read of the target widget on the page (any filter); others untouched', () => {
    client.setQueryData(key('p1', 'users'), grid())
    client.setQueryData(key('p1', 'users', { q: 'x' }), grid())
    client.setQueryData(key('p2', 'users'), grid())
    const h = applyOptimistic(client, { app: 'app-1', page: 'p1', ops: [ban] })
    expect((client.getQueryData(key('p1', 'users')) as ReturnType<typeof grid>).rows[0]).toMatchObject({ data: { status: 'banned' }, __pending: 'update' })
    expect((client.getQueryData(key('p1', 'users', { q: 'x' })) as ReturnType<typeof grid>).rows[0].data.status).toBe('banned')
    expect((client.getQueryData(key('p2', 'users')) as ReturnType<typeof grid>).rows[0].data.status).toBe('active')
    expect(h.widgets).toEqual(['users'])
    expect(pendingOptimistic()).toBe(1)
  })

  it('a read landing while pending gets the change again; done drops it and reads fresh', async () => {
    client.setQueryData(key('p1', 'users'), grid())
    const h = applyOptimistic(client, { app: 'app-1', page: 'p1', ops: [ban] })
    client.setQueryData(key('p1', 'users'), grid()) // e.g. the grid's own refresh after its row action (stale: the run hasn't written yet)
    await flush()
    expect((client.getQueryData(key('p1', 'users')) as ReturnType<typeof grid>).rows[0].data.status).toBe('banned')
    const spy = vi.spyOn(client, 'invalidateQueries')
    h.done()
    expect(pendingOptimistic()).toBe(0)
    expect(spy).toHaveBeenCalled()
    expect(wantsFresh('app-1', 'users')).toBe(true) // past the shared read cache
    client.setQueryData(key('p1', 'users'), grid('banned')) // the real answer replaces the pending row
    await flush()
    expect((client.getQueryData(key('p1', 'users')) as ReturnType<typeof grid>).rows[0]).not.toHaveProperty('__pending')
  })

  it('fail rolls back to the latest server answer', async () => {
    client.setQueryData(key('p1', 'users'), grid())
    const h = applyOptimistic(client, { app: 'app-1', page: 'p1', ops: [ban, { kind: 'insert', widget: 'users', id: 'pending-1', row: { status: 'new' }, position: 'start' }] })
    expect((client.getQueryData(key('p1', 'users')) as ReturnType<typeof grid>).rows).toHaveLength(3)
    h.fail()
    const back = client.getQueryData(key('p1', 'users')) as ReturnType<typeof grid>
    expect(back.rows).toHaveLength(2)
    expect(back.rows[0].data.status).toBe('active')
    h.fail() // settles once
    expect(pendingOptimistic()).toBe(0)
  })

  it('cross-page / cross-app invalidation by source: marked fresh until read, re-read when on screen', () => {
    registerWidgetSources('app-1', 'p1', [{ id: 'users', config: { reference_id: 'REF-USERS' } }, { id: 'kpi', config: { reference_id: 'REF-KPI' } }])
    registerWidgetSources('app-2', 'home', [{ id: 'new_users', config: { reference_id: 'REF-USERS' } }])
    client.setQueryData(['apps', 'widget', 'app-2', 'home', 'new_users', {}, null, null, null], grid())
    client.setQueryData(key('p1', 'kpi'), { type: 'metric', value: 1 })
    expect([...sourcesOf('app-1', 'p1', ['users'])]).toEqual(['reference:REF-USERS'])
    const n = invalidateSources(client, sourcesOf('app-1', 'p1', ['users']))
    expect(n).toBe(1)
    expect(wantsFresh('app-2', 'new_users')).toBe(true)
    expect(client.getQueryState(['apps', 'widget', 'app-2', 'home', 'new_users', {}, null, null, null])?.isInvalidated).toBe(true)
    expect(client.getQueryState(key('p1', 'kpi'))?.isInvalidated).toBe(false)
  })
})

describe('the action tray (completion delivery)', () => {
  it('one long poll for the pending runs; on completion: resolves, invalidates by source, raises run finished', async () => {
    const events: unknown[] = []
    vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { search: '' } }))
    window.addEventListener(APP_RUN_FINISHED_EVENT, (e) => events.push((e as CustomEvent).detail))
    registerWidgetSources('app-1', 'p1', [{ id: 'users', config: { reference_id: 'REF-USERS' } }])
    client.setQueryData(key('p1', 'users'), grid())
    const calls: Array<{ tickets: string[]; wait_ms: number }> = []
    trayDeps.fetch = async (body) => { calls.push(body); return { runs: [{ index: 0, done: true, status: 'completed', run_id: 'r1', result_ok: true, result_message: 'Banned' }] } }
    const off = pageMounted('p1')
    const result = await trackBackgroundRun(client, { ticket: 't1', label: 'Ban user', app: 'app-1', page: 'p1', rule: 'btn-x', widget: 'user_actions', button: 5, sources: new Set(['reference:REF-USERS']) })
    expect(calls[0]).toEqual({ tickets: ['t1'], wait_ms: 20_000 })
    expect(result).toMatchObject({ started: true, status: 'completed', result_message: 'Banned' })
    expect(client.getQueryState(key('p1', 'users'))?.isInvalidated).toBe(true)
    expect(events[0]).toMatchObject({ app: 'app-1', page: 'p1', widget: 'user_actions', button: 5, handled: true })
    off()
    vi.unstubAllGlobals()
  })

  it('navigated away: the tray shows the outcome as a toast and refreshes the whole app\'s widgets', async () => {
    client.setQueryData(['apps', 'widget', 'app-1', 'p9', 'other', {}, null, null, null], grid())
    const toasts: unknown[] = []
    trayDeps.toast = (d) => toasts.push(d)
    trayDeps.fetch = async () => ({ runs: [{ index: 0, done: true, status: 'completed', run_id: 'r1', result_ok: 'false', result_message: 'Already banned' }] })
    await trackBackgroundRun(client, { ticket: 't1', label: 'Ban user', app: 'app-1', page: 'p1', rule: 'btn-x', widget: null, button: null, sources: new Set() })
    expect(toasts).toEqual([{ tone: 'error', title: 'Ban user: that didn’t work', body: 'Already banned' }])
    expect(client.getQueryState(['apps', 'widget', 'app-1', 'p9', 'other', {}, null, null, null])?.isInvalidated).toBe(true)
  })

  it('not done yet: polls again; a network error backs off and retries', async () => {
    let n = 0
    trayDeps.sleep = async () => undefined
    trayDeps.toast = () => undefined
    trayDeps.fetch = async () => {
      n++
      if (n === 1) return { runs: [{ index: 0, done: false, status: 'running', run_id: 'r1' }] }
      if (n === 2) throw new Error('offline')
      return { runs: [{ index: 0, done: true, status: 'failed', run_id: 'r1', error: 'Firebase 500' }] }
    }
    const r = await trackBackgroundRun(client, { ticket: 't', label: 'X', app: 'app-1', page: 'p1', rule: 'r', widget: null, button: null, sources: new Set() })
    expect(n).toBe(3)
    expect(r).toMatchObject({ status: 'failed', error: 'Firebase 500' })
  })
})
