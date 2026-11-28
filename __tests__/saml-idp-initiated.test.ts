import { describe, expect, it } from 'vitest'
import { idpInitiatedAllowed, implicitIdpInitiated, pinIdpInitiatedDefaults } from '@/lib/providers/auth/sso/idp-initiated'
import { responseInResponseTo } from '@/lib/providers/auth/sso/saml'
import { parseSsoProviders } from '@/lib/providers/auth/sso/config'

/**
 * IdP-initiated SAML sign-in is opt-in for new connections; connections
 * written before the change (no key) keep the old default until saved.
 */
describe('IdP-initiated SAML: opt-in per connection', () => {
  const saml = (extra: Record<string, unknown> = {}) => ({ id: 'corp', type: 'saml', entryPoint: 'https://idp.example/sso', idpCert: 'MIIB', ...extra })

  it('a new SAML connection saved through the settings is off; an existing one keeps working, now explicit', () => {
    const previous = JSON.stringify([saml()])
    const next = [saml(), saml({ id: 'new-idp' }), { id: 'g', type: 'oidc', preset: 'google', clientId: 'x' }, saml({ id: 'chosen', allowIdpInitiated: true })]
    const pinned = pinIdpInitiatedDefaults([previous, undefined], next) as Array<Record<string, unknown>>
    expect(pinned.map((e) => [e.id, e.allowIdpInitiated])).toEqual([['corp', true], ['new-idp', false], ['g', undefined], ['chosen', true]])
    // JSON strings stay strings; secret refs are left alone.
    expect(JSON.parse(pinIdpInitiatedDefaults([], JSON.stringify([saml()])) as string)[0].allowIdpInitiated).toBe(false)
    expect(pinIdpInitiatedDefaults([], 'secret://sso')).toBe('secret://sso')
  })

  it('the effective value: explicit wins, a missing key (pre-2027-02 connection) stays on and is reported', () => {
    const [explicitOff] = parseSsoProviders([saml({ allowIdpInitiated: false })])
    const [legacy] = parseSsoProviders([saml()])
    expect(idpInitiatedAllowed(explicitOff as never)).toBe(false)
    expect(idpInitiatedAllowed(legacy as never)).toBe(true)
    expect(implicitIdpInitiated([saml(), saml({ id: 'x', allowIdpInitiated: false })])).toEqual(['corp'])
  })

  it('InResponseTo is read from the signed assertion first, else the Response element', () => {
    const response = Buffer.from('<samlp:Response ID="r" InResponseTo="_outer"><saml:Assertion/></samlp:Response>').toString('base64')
    expect(responseInResponseTo(response, '<saml:SubjectConfirmationData InResponseTo="_signed" Recipient="x"/>')).toBe('_signed')
    expect(responseInResponseTo(response, '<saml:Assertion/>')).toBe('_outer')
    expect(responseInResponseTo(Buffer.from('<samlp:Response ID="r"/>').toString('base64'), '')).toBeNull()
  })
})
