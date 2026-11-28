import { createHash, createPrivateKey, randomUUID, sign, X509Certificate, type KeyObject } from 'node:crypto'

/**
 * Microsoft Entra certificate credentials: a signed client assertion (RFC
 * 7523 JWT, RS256) sent instead of a client secret on the client-credentials
 * grant. Node crypto only.
 *
 * The stored value is one PEM bundle with the private key and the public
 * certificate (what `az ad sp create-for-rbac --create-cert` and most
 * exports produce); the certificate's thumbprints go in the JWT header so
 * Entra can pick the registered certificate.
 */

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url')

export interface ParsedMicrosoftCertificate {
  key: KeyObject
  /** SHA-1 thumbprint (x5t) and SHA-256 thumbprint (x5t#S256), base64url. */
  x5t: string
  x5tS256: string
  /** Certificate expiry (validTo), for diagnostics. */
  notAfter: string | null
}

export function parseMicrosoftCertificate(pem: string, passphrase?: string | null): ParsedMicrosoftCertificate {
  const text = String(pem ?? '').replace(/\r\n/g, '\n').trim()
  const certMatch = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(text)
  if (!certMatch) throw new Error('The certificate PEM has no "BEGIN CERTIFICATE" block: paste the private key and the certificate together')
  const keyMatch = /-----BEGIN (?:ENCRYPTED |RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:ENCRYPTED |RSA )?PRIVATE KEY-----/.exec(text)
  if (!keyMatch) throw new Error('The certificate PEM has no private key block: paste the private key and the certificate together')
  let key: KeyObject
  try {
    key = createPrivateKey({ key: keyMatch[0], format: 'pem', ...(passphrase ? { passphrase } : {}) })
  } catch {
    // Never echo key material.
    throw new Error(passphrase ? 'The certificate private key could not be read: check the passphrase' : 'The certificate private key could not be read (encrypted keys need the passphrase)')
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The certificate key must be an RSA key')
  let cert: X509Certificate
  try { cert = new X509Certificate(certMatch[0]) } catch { throw new Error('The certificate block is not a valid X.509 certificate') }
  const der = cert.raw
  return {
    key,
    x5t: b64url(createHash('sha1').update(der).digest()),
    x5tS256: b64url(createHash('sha256').update(der).digest()),
    notAfter: cert.validTo ?? null,
  }
}

/** A client assertion for `tokenUrl`, valid for 10 minutes. */
export function buildMicrosoftClientAssertion(opts: {
  clientId: string
  tokenUrl: string
  certificatePem: string
  passphrase?: string | null
  now?: number
}): string {
  const cert = parseMicrosoftCertificate(opts.certificatePem, opts.passphrase)
  const iat = Math.floor((opts.now ?? Date.now()) / 1000)
  const header = { alg: 'RS256', typ: 'JWT', x5t: cert.x5t, 'x5t#S256': cert.x5tS256 }
  const payload = { aud: opts.tokenUrl, iss: opts.clientId, sub: opts.clientId, jti: randomUUID(), nbf: iat, iat, exp: iat + 600 }
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const signature = sign('RSA-SHA256', Buffer.from(input), cert.key)
  return `${input}.${b64url(signature)}`
}
