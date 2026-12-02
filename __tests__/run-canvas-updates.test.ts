/**
 * Live run views (Save & Test runner, run page) on a big workflow: the
 * runtime canvas re-renders only the cards whose overlay changed, and the
 * test runner turns its event stream into batched state flushes.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeRunOverlay, sameNodeRunOverlay, stableRecord } from '@/lib/workflow-run-overlay'

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8')

describe('runtime canvas: only changed cards re-render', () => {
  const nodes = Array.from({ length: 300 }, (_, i) => ({ id: `n${i}`, type: 'log', label: `Step ${i}`, position: { x: 0, y: i * 100 }, config: {} })) as any[]
  const edges = nodes.slice(1).map((n, i) => ({ id: `e${i}`, source: nodes[i].id, target: n.id })) as any[]

  it('one more completed step changes the overlay of two cards, not 300', () => {
    const results: Record<string, any> = {}
    for (let i = 0; i < 100; i++) results[`n${i}`] = { status: 'success', duration_ms: 3 }
    const before = computeRunOverlay({ nodes, edges, nodeResults: results, pausedNodeId: null, runWaiting: false, activeNodeId: 'n100' })
    const after = computeRunOverlay({ nodes, edges, nodeResults: { ...results, n100: { status: 'success', duration_ms: 4 } }, pausedNodeId: null, runWaiting: false, activeNodeId: 'n101' })
    const changed = nodes.filter((n) => !sameNodeRunOverlay(before.nodes[n.id], after.nodes[n.id])).map((n) => n.id)
    expect(changed).toEqual(['n100', 'n101'])
  })

  it('compares every field that a card draws', () => {
    expect(sameNodeRunOverlay({ status: 'completed', durationMs: 1 }, { status: 'completed', durationMs: 1 })).toBe(true)
    expect(sameNodeRunOverlay({ status: 'completed', durationMs: 1 }, { status: 'completed', durationMs: 2 })).toBe(false)
    expect(sameNodeRunOverlay({ status: 'completed', takenBranches: ['Yes'] }, { status: 'completed', takenBranches: ['No'] })).toBe(false)
    expect(sameNodeRunOverlay({ status: 'running', current: true }, { status: 'running' })).toBe(false)
    expect(sameNodeRunOverlay({ status: 'failed', error: 'a' }, { status: 'failed', error: 'b' })).toBe(false)
    expect(sameNodeRunOverlay(undefined, undefined)).toBe(true)
    expect(sameNodeRunOverlay(undefined, { status: 'not_run' })).toBe(false)
  })

  it('edge tones stay the same object while unchanged', () => {
    const a = { e1: 'success' as const }
    expect(stableRecord(a, { e1: 'success' })).toBe(a)
    expect(stableRecord(a, { e1: 'danger' })).not.toBe(a)
    expect(stableRecord(a, { e1: 'success', e2: 'success' })).not.toBe(a)
  })

  it('the canvas renders memoised cards with stable callbacks', () => {
    const canvas = read('components/automations/runtime-canvas.tsx')
    expect(canvas).toMatch(/const RuntimeNodeCard = memo\(function RuntimeNodeCard\(/)
    expect(canvas).toContain('sameNodeRunOverlay(a.run, b.run)')
    const card = canvas.slice(canvas.indexOf('<RuntimeNodeCard'), canvas.indexOf('/>', canvas.indexOf('<RuntimeNodeCard')))
    expect(card).toContain('onToggle={onToggleNode}')
    expect(card).not.toMatch(/=\{\(/) // no inline closures (they would defeat the memo)
  })
})

describe('flow animations on big workflows', () => {
  const edges = read('components/automations/edge-renderer.tsx')

  it('moves the flow dashes only on small graphs, or into the step a run is on now', () => {
    expect(edges).toMatch(/const animateFlows = routes\.length <= FLOW_ANIMATION_MAX_EDGES/)
    expect(edges).toContain('animateFlows || tone === "warning"')
    expect(edges).toContain('isActive && animateFlows')
  })

  it("the designer's canvas stops its flow behind the test runner", () => {
    expect(read('components/automations/workflow-builder.tsx')).toContain('isActive={isActive && !showTestRunner}')
  })
})

describe('test runner: batched state flushes', () => {
  const runner = read('components/automations/test-runner.tsx')
  const handler = runner.slice(runner.indexOf('function handleSSEEvent('), runner.indexOf('async function processResumeResponse('))

  it('events update refs and schedule a flush instead of setting state per event', () => {
    expect(handler).not.toMatch(/setNodeResults\(|setActiveNodeId\(|setLogs\(/)
    expect(handler.match(/flushRef\.current\.schedule\(\)/g)?.length).toBeGreaterThanOrEqual(3)
  })

  it('prompts (test User Task, server event) and the end of the run flush at once', () => {
    const task = handler.slice(handler.indexOf("status === 'test_user_task'"), handler.indexOf("status === 'test_server_event'"))
    expect(task).toContain('flushRef.current.flushNow()')
    const event = handler.slice(handler.indexOf("status === 'test_server_event'"), handler.indexOf("case 'node_error'"))
    expect(event).toContain('flushRef.current.flushNow()')
    const done = handler.slice(handler.indexOf("case 'done'"))
    expect(done).toContain('flushRef.current.flushNow()')
  })

  it('renders a capped log list', () => {
    expect(runner).toMatch(/const LOG_RENDER_LIMIT = \d+/)
    expect(runner).toContain('visibleLogs.map(')
  })
})
