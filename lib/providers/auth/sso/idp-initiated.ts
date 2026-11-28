/**
 * IdP-initiated SAML sign-in (an unsolicited response, no AuthnRequest of
 * ours) is opt-in per connection: `allowIdpInitiated: true`. It can't be
 * tied to the browser that receives it, so anyone with an account at the
 * IdP can sign a victim's browser into the attacker's account (login CSRF).
 *
 * Compatibility: until 2027-02 the setting defaulted to on. A SAML
 * connection that doesn't say (no `allowIdpInitiated` key) is one written
 * before the change and keeps working; every connection saved through the
 * instance settings from now on carries an explicit value — off for a
 * connection that is new, on for one that existed (and relied on the old
 * default). So: new connections default off; existing ones are unchanged
 * until an administrator turns it off. Dependency-free (instance settings
 * import it).
 */

export function idpInitiatedAllowed(idp: { allowIdpInitiated?: boolean | null }): boolean {
  return idp.allowIdpInitiated !== false
}

/** SAML connections that accept IdP-initiated sign-in only through the pre-2027-02 default. */
export function implicitIdpInitiated(list: unknown): string[] {
  return entries(list).filter((e) => e.type === 'saml' && !('allowIdpInitiated' in e)).map((e) => String(e.id ?? ''))
}

function entries(value: unknown): Array<Record<string, unknown>> {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return [] }
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  return list.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
}

/**
 * Before `auth.sso_providers` is saved: give every SAML connection without
 * `allowIdpInitiated` an explicit value — true when a SAML connection with
 * that id existed before (`previous`, the stored value and / or the
 * environment's), false when it is new. Returns `next` in its own shape (a
 * JSON string stays a string); anything unparseable (e.g. a secret://
 * reference) is returned as it is.
 */
export function pinIdpInitiatedDefaults(previous: unknown[], next: unknown): unknown {
  let parsed: unknown = next
  if (typeof next === 'string') {
    try { parsed = JSON.parse(next) } catch { return next }
  }
  const existing = new Set(previous.flatMap((p) => entries(p)).filter((e) => e.type === 'saml').map((e) => String(e.id ?? '')))
  const pin = (e: unknown) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return e
    const entry = e as Record<string, unknown>
    if (entry.type !== 'saml' || 'allowIdpInitiated' in entry) return entry
    return { ...entry, allowIdpInitiated: existing.has(String(entry.id ?? '')) }
  }
  const pinned = Array.isArray(parsed) ? parsed.map(pin) : pin(parsed)
  return typeof next === 'string' ? JSON.stringify(pinned) : pinned
}
