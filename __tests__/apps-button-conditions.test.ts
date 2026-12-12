import { describe, expect, it } from 'vitest'
import { actionButtonSchema } from '@/lib/apps/schema'
import { buttonsInScope } from '@/components/apps/widgets/widget-view'
import type { AppScope } from '@/lib/apps/variables'

const scope = (v: Record<string, unknown>, filter: Record<string, unknown> = {}): AppScope => ({ param: {}, var: v, filter, sys: { user: { id: 'u1', email: 'a@example.com', name: 'A' }, now: new Date().toISOString() } as never })
const on = { column: 'var.p_active', operator: 'eq', value: 'Yes' }
const btn = (label: string, extra: Record<string, unknown>) => actionButtonSchema.parse({ label, action: { kind: 'copy_link' }, ...extra })

describe('button show_if / disable_if', () => {
  const buttons = [
    btn('Switch off', { show_if: { match: 'all', conditions: [on] } }),
    btn('Switch on', { show_if: { match: 'all', conditions: [{ ...on, operator: 'neq' }] } }),
    btn('Edit', { disable_if: { match: 'all', conditions: [{ column: 'var.owner', operator: 'is_set' }] }, disable_if_reason: 'Owned by a host' }),
  ] as unknown as Array<Record<string, unknown>>

  it('validates in the schema', () => {
    expect(buttons[0].show_if).toEqual({ match: 'all', conditions: [on] })
    expect(() => actionButtonSchema.parse({ label: 'x', action: { kind: 'copy_link' }, show_if: { match: 'all', conditions: [{ column: '', operator: 'eq' }] } })).toThrow()
  })

  it('shows one of a toggle pair and disables on record data, keeping indexes', () => {
    const active = buttonsInScope(buttons, scope({ p_active: 'Yes', owner: 'host-1' }))
    expect(active.map((b) => !!b.hidden_now)).toEqual([false, true, false])
    expect(active[2].disabled_reason).toBe('Owned by a host')
    const inactive = buttonsInScope(buttons, scope({ p_active: 'No', owner: '' }))
    expect(inactive.map((b) => !!b.hidden_now)).toEqual([true, false, false])
    expect(inactive[2].disabled_reason ?? null).toBeNull()
  })

  it('a filter value works too, and rule-disabled buttons stay disabled', () => {
    const b = [btn('Close', { show_if: { match: 'all', conditions: [{ column: 'filter.status', operator: 'neq', value: 'closed' }] } })] as unknown as Array<Record<string, unknown>>
    expect(buttonsInScope(b, scope({}, { status: 'closed' }))[0].hidden_now).toBe(true)
    expect(buttonsInScope(b, scope({}, { status: 'open' }), 'all')[0].disabled_reason).toBe('Not available right now')
  })

})
