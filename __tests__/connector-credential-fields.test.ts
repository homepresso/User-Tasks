import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConnectorFieldRenderer } from '@/components/connectors/connector-field-renderer'
import { credentialFieldState, credentialStatus } from '@/lib/connectors/form-state'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { MASKED_SECRET } from '@/lib/secret-format'

const firebase = getConnectorDefinition('firebase')!

describe('credential field states', () => {
  it('tells stored, empty and entered values apart', () => {
    expect(credentialFieldState(MASKED_SECRET)).toBe('stored')
    expect(credentialFieldState('enc:v1:abc')).toBe('stored')
    expect(credentialFieldState('')).toBe('empty')
    expect(credentialFieldState(undefined)).toBe('empty')
    expect(credentialFieldState('new-secret')).toBe('entered')
  })

  it('reports set / not_set per credential field for API and MCP responses', () => {
    expect(credentialStatus(firebase.credentialFields, { service_account_json: 'enc:v1:xyz' }))
      .toEqual({ service_account_json: 'set', webhook_secret: 'not_set' })
    expect(credentialStatus(firebase.credentialFields, { service_account_json: 'x', webhook_secret: 's' }))
      .toEqual({ service_account_json: 'set', webhook_secret: 'set' })
  })
})

describe('connector edit screen credentials', () => {
  const render = (values: Record<string, unknown>, editing = true) =>
    renderToStaticMarkup(createElement(ConnectorFieldRenderer, { fields: firebase.credentialFields, values, onChange: () => {}, editing }))

  it('shows a stored key as Set · Replace and an unset optional secret as its own Not set input', () => {
    const html = render({ service_account_json: MASKED_SECRET })
    expect(html).toContain('data-testid="credential-status-service_account_json"')
    expect(html).toMatch(/credential-status-service_account_json"[^>]*>Set</)
    expect(html).toContain('data-testid="credential-replace-service_account_json"')
    // The masked sentinel is never put in an input
    expect(html).not.toContain(MASKED_SECRET)
    // Webhook secret: visible, typeable, marked Not set
    expect(html).toMatch(/credential-status-webhook_secret"[^>]*>Not set</)
    expect(html).toMatch(/<input[^>]*type="password"/)
    expect(html).not.toContain('credential-replace-webhook_secret')
  })

  it('shows both as Set when both are stored', () => {
    const html = render({ service_account_json: MASKED_SECRET, webhook_secret: MASKED_SECRET })
    expect(html).toContain('credential-replace-webhook_secret')
    expect(html).toMatch(/credential-status-webhook_secret"[^>]*>Set</)
  })

  it('leaves the setup dialog (not editing) as plain inputs', () => {
    const html = render({}, false)
    expect(html).not.toContain('credential-status-')
    expect(html).toContain('<textarea')
  })
})

describe('connector webhook metadata', () => {
  it('Firebase and GitHub name their webhook URL and secret field', () => {
    for (const key of ['firebase', 'github']) {
      const def = getConnectorDefinition(key)!
      expect(def.webhook?.path).toMatch(new RegExp(`^/api/webhooks/${key}/\\{integration_id\\}\\?hook=`))
      expect(def.credentialFields.some((f) => f.key === def.webhook?.secretField)).toBe(true)
    }
  })
})
