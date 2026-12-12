/**
 * R1: "Show a message" as a toast (default, as before), a banner at the top
 * of the page, or a dialog with OK that the rule waits for — with a tone, a
 * title and text with variables.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ACTION_GROUPS, describeAction, normaliseRules, ruleProblems, runRules, type EngineEnv, type RuleAction } from '@/lib/apps/rules'

const src = (f: string) => readFileSync(path.resolve(__dirname, '..', f), 'utf8')
const rule = (then: unknown[]) => normaliseRules([{ id: 'r', when: { type: 'page_loaded' }, then }])[0]

describe('Show a message', () => {
  it('banner / dialog with a title; old messages stay toasts', () => {
    const r = rule([{ type: 'message', text: 'Saved {{var.n}}', display: 'banner', title: 'Done', tone: 'success' }, { type: 'message', text: 'x' }])
    expect(r.then[0]).toMatchObject({ display: 'banner', title: 'Done' })
    expect(r.then[1]).not.toHaveProperty('display')
    expect(describeAction(r.then[0])).toBe('Banner: Done — Saved {{var.n}}')
    expect(describeAction(r.then[1])).toBe('Message: x')
  })

  it('is the first thing in the action menu', () => {
    expect(ACTION_GROUPS[0].types).toEqual(['message', 'confirm', 'prompt'])
  })

  it('variables in the title are checked', () => {
    const p = ruleProblems([rule([{ type: 'message', text: 'ok', title: '{{var.nope}}', display: 'dialog' }])], { params: [], vars: [], filters: [], widgets: new Map(), pages: [] })
    expect(p).toEqual([expect.objectContaining({ message: 'Unknown variable “nope”' })])
  })

  it('a dialog message holds the rule until it resolves (the runtime awaits OK)', async () => {
    const order: string[] = []
    let ok: () => void = () => {}
    const env: EngineEnv = {
      scope: () => ({ param: {}, var: {}, sys: {} as never, filter: {} }), setVariable: () => ({ changed: false }), runServer: async () => null,
      runClient: async (a: RuleAction) => { order.push(a.type); if (a.type === 'message') await new Promise<void>((r) => { ok = r }); return null },
    }
    const done = runRules([rule([{ type: 'message', text: 'Read me', display: 'dialog' }, { type: 'copy', text: 'after' }])], { type: 'page_loaded', payload: {} }, env)
    await vi.waitFor(() => expect(order).toEqual(['message']))
    ok()
    await done
    expect(order).toEqual(['message', 'copy'])
  })

  it('the page runtime draws banners and the OK dialog', () => {
    const rt = src('components/apps/runtime.tsx')
    expect(rt).toMatch(/action\.display === "banner"/)
    expect(rt).toMatch(/action\.display === "dialog"[\s\S]{0,120}await new Promise<void>/)
    expect(rt).toContain('data-app-banner=')
    expect(rt).toContain('data-app-message-dialog=')
  })
})
