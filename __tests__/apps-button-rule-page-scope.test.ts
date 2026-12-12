import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { derivedButtonRules } from '@/lib/apps/button-rules'

/**
 * A button that starts a workflow with a prompt / inputs runs through a rule
 * derived from the page (derivedButtonRules). The server looks such rules up on
 * the page (loadRuleForAction), so the runtime must send the page id for them —
 * otherwise "That rule does not exist".
 */
describe('derived button rules are page rules for the actions endpoint', () => {
  it('the runtime counts derived button rules in pageRuleIds', () => {
    const src = readFileSync('components/apps/runtime.tsx', 'utf8')
    const line = src.split('\n').find((l) => l.includes('const pageRuleIds'))
    expect(line).toBeDefined()
    expect(line).toContain('derivedButtonRules(page.layout)')
  })

  it('a prompted start_workflow button derives a rule with a stable id', () => {
    const layout = { widgets: [{ id: 'user_actions', type: 'actions', config: { buttons: [
      { label: 'Adjust', action: { kind: 'open_url', url: 'https://example.com' } },
      { label: 'Send notification', action: { kind: 'start_workflow', workflow_id: '6d8775e6-c00e-4f97-b72e-a784e6e0072c', inputs: { user_id: '{{filter.user}}' }, prompt: { title: 'Send', fields: [{ name: 'title', label: 'Title', kind: 'text' }] } } },
    ] } }] }
    const ids = derivedButtonRules(layout).map((r) => r.id)
    expect(ids).toEqual(['btn-user_actions-1'])
  })
})
