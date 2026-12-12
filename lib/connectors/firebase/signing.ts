import { createHash, createSign, randomUUID } from 'node:crypto'

/**
 * Cloud Storage V4 signed URLs (GOOG4-RSA-SHA256), signed locally with the
 * service-account key — no IAM signBlob call, no network. Pure and
 * deterministic for a given key, object and time (tests pin the clock).
 * https://cloud.google.com/storage/docs/access-control/signing-urls-manually
 */

export const MAX_SIGNED_URL_SECONDS = 7 * 24 * 60 * 60

/** RFC 3986 percent-encoding (encodeURIComponent leaves !'()* alone). */
export function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** An object name in a path: each segment encoded, slashes kept. */
export function encodeObjectPath(name: string): string {
  return name.split('/').map(rfc3986).join('/')
}

function stamp(date: Date): { datetime: string; day: string } {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return { datetime: iso, day: iso.slice(0, 8) }
}

export interface SignedUrlInput {
  bucket: string
  object: string
  clientEmail: string
  privateKey: string
  method?: string
  expiresInSeconds?: number
  /** For uploads (PUT): the browser must send exactly this Content-Type. */
  contentType?: string
  /** Extra query parameters to sign (response-content-disposition …). */
  query?: Record<string, string>
  now?: Date
  host?: string
}

export interface SignedUrl { url: string; expires_at: string; method: string; canonical_request: string; string_to_sign: string }

export function signStorageUrl(input: SignedUrlInput): SignedUrl {
  const method = (input.method ?? 'GET').toUpperCase()
  const expires = Math.floor(input.expiresInSeconds ?? 900)
  if (!(expires >= 1 && expires <= MAX_SIGNED_URL_SECONDS)) throw new Error(`expires_in_seconds must be between 1 and ${MAX_SIGNED_URL_SECONDS} (7 days).`)
  const now = input.now ?? new Date()
  const { datetime, day } = stamp(now)
  const host = input.host ?? 'storage.googleapis.com'
  const scope = `${day}/auto/storage/goog4_request`
  const headers: Record<string, string> = { host }
  if (input.contentType) headers['content-type'] = input.contentType
  const signedHeaders = Object.keys(headers).sort().join(';')
  const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k].trim()}\n`).join('')
  const params: Record<string, string> = {
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': `${input.clientEmail}/${scope}`,
    'X-Goog-Date': datetime,
    'X-Goog-Expires': String(expires),
    'X-Goog-SignedHeaders': signedHeaders,
    ...(input.query ?? {}),
  }
  const canonicalQuery = Object.keys(params).sort().map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`).join('&')
  const path = `/${input.bucket}/${encodeObjectPath(input.object)}`
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n')
  const stringToSign = ['GOOG4-RSA-SHA256', datetime, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const signer = createSign('RSA-SHA256')
  signer.update(stringToSign)
  const signature = signer.sign(input.privateKey).toString('hex')
  return {
    url: `https://${host}${path}?${canonicalQuery}&X-Goog-Signature=${signature}`,
    expires_at: new Date(now.getTime() + expires * 1000).toISOString(),
    method,
    canonical_request: canonicalRequest,
    string_to_sign: stringToSign,
  }
}

/** The Firebase-style download URL for an object with a download token (what getDownloadURL() returns). */
export function firebaseDownloadUrl(bucket: string, object: string, token: string): string {
  return `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media&token=${encodeURIComponent(token)}`
}

export function newDownloadToken(): string {
  return randomUUID()
}
