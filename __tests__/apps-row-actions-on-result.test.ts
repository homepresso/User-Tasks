import { describe, expect, it } from 'vitest'
import { appRuleSchema, runRules, type EngineEnv } from '@/lib/apps/rules'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { WIDGET_CONFIG_SCHEMAS, rowActionSchema } from '@/lib/apps/schema'
import { rowActionEvents } from '@/lib/apps/events'
import { systemVariables, type AppScope } from '@/lib/apps/variables'

const WF = '22222222-2222-4222-8222-222222222222'

function env(serverResults: unknown[], confirmAnswer = true) {
  const calls: string[] = []
  const messages: string[] = []
  const sys = systemVariables({ user: { id: 'u1', name: 'Ada' }, now: new Date('2026-12-02T10:00:00Z') })
  let n = 0
  const e: EngineEnv = {
    scope: (): AppScope => ({ param: {}, var: {}, sys, filter: {} }),
    setVariable: () => ({ changed: false }),
    runClient: async (a: any) => { calls.push(`client:${a.type}`); if (a.type === 'message') messages.push(a.text); return a.type === 'confirm' ? confirmAnswer : null },
    runServer: async (_r, path, slots) => { calls.push(`server:${path}:${JSON.stringify(slots)}`); return serverResults[n++] },
  }
  return { e, calls, messages }
}

const grid = (row_actions: unknown[]) => ({ widgets: [{ id: 'g', type: 'data_grid', config: WIDGET_CONFIG_SCHEMAS.data_grid.parse({ source: 'reference', reference_id: WF, row_actions }) }] })

describe('grid row actions start workflows with row values and react to the result', () => {
  const action = rowActionSchema.parse({
    label: 'Move', inline: true, show_if: { match: 'all', conditions: [{ column: 'row.status', operator: 'neq', value: 'cancelled' }] },
    action: {
      kind: 'start_workflow', workflow_id: WF, inputs: { booking_id: '{{row._id}}', confirmOverCapacity: 'false' }, success_message: 'Moved',
      on_result: [{ when: { match: 'all', conditions: [{ column: 'result_code', operator: 'eq', value: 'over_capacity' }] }, confirm: { title: 'Class is full', message: 'Go over capacity?' }, rerun_inputs: { confirmOverCapacity: 'true' } }],
    },
  })
  const [rule] = derivedButtonRules(grid([action]))

  it('derives a valid row action rule that waits for the run and names the result variable', () => {
    expect(appRuleSchema.safeParse(rule).success).toBe(true)
    expect(rule.when).toMatchObject({ type: 'row_action', widget: 'g', button: 0 })
    const start = rule.then.find((a: any) => a.type === 'start_workflow') as any
    expect(start).toMatchObject({ wait: true, result_variables: ['result_code'], inputs: { booking_id: '{{event.row._id}}' } })
  })

  it('a normal result: success message, no confirm', async () => {
    const t = env([{ started: true, status: 'completed', result_code: 'ok' }])
    await runRules([rule], rowActionEvents('g', 0, 'Move', [{ id: 'b1', _id: 'b1' }])[0], t.e)
    expect(t.calls.filter((c) => c.startsWith('server')).length).toBe(1)
    expect(t.calls[0]).toContain('"inputs.booking_id":"b1"')
    expect(t.messages).toEqual(['Moved'])
    expect(t.calls).not.toContain('client:confirm')
  })

  it('over capacity: asks, then runs again with confirmOverCapacity true', async () => {
    const t = env([{ started: true, status: 'completed', result_code: 'over_capacity' }, { started: true, status: 'completed', result_code: 'ok' }])
    await runRules([rule], rowActionEvents('g', 0, 'Move', [{ id: 'b1', _id: 'b1' }])[0], t.e)
    const servers = t.calls.filter((c) => c.startsWith('server'))
    expect(servers).toHaveLength(2)
    expect(servers[1]).toContain('"inputs.confirmOverCapacity":"true"')
    expect(t.calls).toContain('client:confirm')
    expect(t.messages).toEqual(['Moved'])
  })

  it('declining the confirmation does not run again', async () => {
    const t = env([{ started: true, status: 'completed', result_code: 'over_capacity' }], false)
    await runRules([rule], rowActionEvents('g', 0, 'Move', [{ id: 'b1', _id: 'b1' }])[0], t.e)
    expect(t.calls.filter((c) => c.startsWith('server'))).toHaveLength(1)
    expect(t.messages).toEqual([])
  })

  it('a row-level confirmation gates the rest; open_page row actions pass row values', async () => {
    const [r2] = derivedButtonRules(grid([{ label: 'Refund', confirm: { title: 'Refund?' }, action: { kind: 'start_workflow', workflow_id: WF, inputs: { id: '{{row.id}}' } } }]))
    const no = env([{ started: true }], false)
    await runRules([r2], rowActionEvents('g', 0, 'Refund', [{ id: 'p1' }])[0], no.e)
    expect(no.calls.filter((c) => c.startsWith('server'))).toHaveLength(0)
    const yes = env([{ started: true }], true)
    await runRules([r2], rowActionEvents('g', 0, 'Refund', [{ id: 'p1' }])[0], yes.e)
    expect(yes.calls.filter((c) => c.startsWith('server'))).toHaveLength(1)
    const [r3] = derivedButtonRules(grid([{ label: 'Open', action: { kind: 'open_page', page_slug: 'booking', filters: { booking: '{{row._id}}' } } }]))
    expect(r3.then[0]).toMatchObject({ type: 'navigate', page_slug: 'booking', filters: { booking: '{{event.row._id}}' } })
  })

  it('row actions without an action keep using page rules (no derived rule)', () => {
    expect(derivedButtonRules(grid([{ label: 'Tag' }]))).toEqual([])
  })
})

describe('buttons react to a workflow result too', () => {
  it('a button with on_result starts directly and waits', () => {
    const layout = { widgets: [{ id: 'b', type: 'actions', config: WIDGET_CONFIG_SCHEMAS.actions.parse({ buttons: [{ label: 'Move', action: { kind: 'start_workflow', workflow_id: WF, on_result: [{ when: { conditions: [{ column: 'result.result_code', operator: 'eq', value: 'over_capacity' }] }, message: 'Class is full', tone: 'warning' }] } }] }) }] }
    const [r] = derivedButtonRules(layout)
    expect(r.then.find((a: any) => a.type === 'start_workflow')).toMatchObject({ wait: true, result_variables: ['result_code'] })
    expect(r.then.some((a: any) => a.type === 'message' && a.text === 'Class is full' && a.when)).toBe(true)
  })
})
