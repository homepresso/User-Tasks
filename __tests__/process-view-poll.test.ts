import { describe, it, expect } from 'vitest'
import { mergeProcessView, processViewKnown, processViewPollMs, unchangedPolls } from '@/lib/automations/process-view-poll'

describe('processViewPollMs', () => {
  it('polls every ~4 s while running, 5 s while waiting, not at all when finished', () => {
    expect(processViewPollMs('running')).toBe(4000)
    expect(processViewPollMs('queued')).toBe(4000)
    expect(processViewPollMs('waiting_for_event')).toBe(5000)
    expect(processViewPollMs('paused')).toBe(5000)
    expect(processViewPollMs('completed')).toBe(false)
    expect(processViewPollMs('failed')).toBe(false)
    expect(processViewPollMs(undefined)).toBe(false)
  })

  it('backs off exponentially while polls bring nothing new, up to a cap', () => {
    expect([0, 1, 2, 3, 9].map((n) => processViewPollMs('running', n))).toEqual([4000, 8000, 16000, 16000, 16000])
    expect([0, 1, 2, 3, 9].map((n) => processViewPollMs('waiting_for_event', n))).toEqual([5000, 10000, 20000, 30000, 30000])
  })

  it('does not poll while the page is hidden', () => {
    const doc = globalThis as unknown as { document?: { hidden: boolean } }
    const saved = doc.document
    doc.document = { hidden: true }
    try {
      expect(processViewPollMs('running')).toBe(false)
    } finally {
      if (saved === undefined) delete doc.document
      else doc.document = saved
    }
  })
})

describe('process view merge (incremental polls)', () => {
  const first = {
    workflow: { id: 'wf', name: 'Big', nodes: [{ id: 'n1' }], edges: [{ id: 'e1' }], swimlanes: [] },
    run: { id: 'r1', status: 'running', execution_trace: [{ t: 1 }], node_results: { n1: {} }, variables: { a: 1 }, pause_variables: null },
    logs: [{ id: 'l1', created_at: '2026-12-01T00:00:01Z' }],
    compareRun: { id: 'c1' },
    tasks: [],
    definitionKey: 'version:v1',
    runKey: 'k1',
    logsMode: 'all',
    unchanged: [],
  }

  it('sends what the page has: definition key, run key and the last log time', () => {
    expect(processViewKnown(undefined)).toBeUndefined()
    expect(processViewKnown(first)).toEqual({ definitionKey: 'version:v1', runKey: 'k1', logsAfter: '2026-12-01T00:00:01Z' })
  })

  it('keeps the parts the server left out and counts unchanged polls', () => {
    const a = mergeProcessView(undefined, first)
    expect(a._unchanged).toBe(0)
    const answer = {
      workflow: { id: 'wf', name: 'Big' }, run: { id: 'r1', status: 'running', title: null }, logs: [], compareRun: null, tasks: [],
      definitionKey: 'version:v1', runKey: 'k1', logsMode: 'after', unchanged: ['definition', 'run', 'compare'],
    }
    const b = mergeProcessView(a, answer)
    expect(b.workflow.nodes).toEqual([{ id: 'n1' }])
    expect(b.workflow.edges).toEqual([{ id: 'e1' }])
    expect(b.run.execution_trace).toEqual([{ t: 1 }])
    expect(b.run.variables).toEqual({ a: 1 })
    expect(b.logs.map((l: any) => l.id)).toEqual(['l1'])
    expect(b.compareRun).toEqual({ id: 'c1' })
    expect(b._unchanged).toBe(1)
    expect(mergeProcessView(b, answer)._unchanged).toBe(2)
  })

  it('appends new logs (once) and resets the backoff when something changed', () => {
    const a = mergeProcessView(undefined, first)
    const b = mergeProcessView(a, {
      ...first, workflow: { id: 'wf', name: 'Big' }, run: { id: 'r1', status: 'running' }, compareRun: null,
      logs: [{ id: 'l1', created_at: '2026-12-01T00:00:01Z' }, { id: 'l2', created_at: '2026-12-01T00:00:02Z' }],
      logsMode: 'after', unchanged: ['definition', 'run', 'compare'],
    })
    expect(b.logs.map((l: any) => l.id)).toEqual(['l1', 'l2'])
    expect(b._unchanged).toBe(0)
  })

  it('takes a full answer as is (run finished: new state, all logs)', () => {
    const a = mergeProcessView(undefined, first)
    const done = { ...first, run: { ...first.run, status: 'completed', execution_trace: [{ t: 1 }, { t: 2 }] }, runKey: 'k2', logs: [{ id: 'l9', created_at: 'x' }], compareRun: { id: 'c2' } }
    const b = mergeProcessView(a, done)
    expect(b.run.execution_trace).toHaveLength(2)
    expect(b.logs.map((l: any) => l.id)).toEqual(['l9'])
    expect(b.compareRun).toEqual({ id: 'c2' })
    expect(b._unchanged).toBe(0)
  })

  it('timeline: counts identical answers', () => {
    const t = { live: true, header: { status: 'running' }, events: [{ id: 'e' }] }
    expect(unchangedPolls(undefined, t)).toBe(0)
    expect(unchangedPolls({ ...t, _unchanged: 2 }, t)).toBe(3)
    expect(unchangedPolls({ ...t, _unchanged: 2 }, { ...t, events: [] })).toBe(0)
  })
})
