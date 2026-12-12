/**
 * The Agent panel's request size (B1): images and PDFs travel as base64 in
 * the upload and in the chat request, and the host refuses bodies over its
 * limit before our code runs (Vercel: 4.5 MB → 413, a non-JSON page). These
 * pure helpers keep every request under the limit the server announces and
 * turn a 413 into plain language. Client-safe (no I/O).
 */
import { attachmentForStorage } from './attachments-core'
import type { ChatAttachment, ChatMessage } from './types'

/** Body limit assumed until the server announces its own (Vercel's 4.5 MB less headroom for headers and JSON). */
export const DEFAULT_MAX_REQUEST_BYTES = 4_000_000
/** Hosts without a platform body cap (self-hosted): the chat route's own ceiling. */
export const SELF_HOSTED_MAX_REQUEST_BYTES = 40_000_000

/** The request body limit of this deployment (server side: Vercel caps function bodies at 4.5 MB). */
export function maxRequestBytes(env: Record<string, string | undefined> = process.env): number {
  const configured = Number(env.ASSISTANT_MAX_REQUEST_BYTES)
  if (Number.isFinite(configured) && configured >= 1_000_000) return Math.min(configured, SELF_HOSTED_MAX_REQUEST_BYTES)
  return env.VERCEL ? DEFAULT_MAX_REQUEST_BYTES : SELF_HOSTED_MAX_REQUEST_BYTES
}

export const TOO_LARGE_UPLOAD = 'This file is too large to send. Images are reduced automatically; for a large PDF, send fewer pages or attach page images (PNG / JPEG) instead.'
export const TOO_LARGE_MESSAGE = 'This message is too large to send with its attachments. Remove an attachment (or send it on its own message), or for a large PDF attach page images instead.'

/** The readable error for a refused request (413 is the host's "too large", whatever the body says). */
export function requestErrorText(status: number, serverError: string | null | undefined, fallback: string, tooLarge: string = TOO_LARGE_UPLOAD): string {
  if (status === 413) return serverError && !/^<|FUNCTION_PAYLOAD_TOO_LARGE/i.test(serverError) ? serverError : tooLarge
  return serverError || fallback
}

/** UTF-8 size of a string (the data URLs are ASCII; message text may not be). */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

function carriesBytes(a: ChatAttachment): boolean {
  return (a.kind === 'image' && Boolean(a.data_url)) || (a.kind === 'document' && (Boolean(a.data_url) || Boolean(a.page_images?.length))) || Boolean(a.infopath)
}

/**
 * Image bytes go with the latest two user messages that carry images; PDF
 * bytes (and page images) with the latest user message that carries a PDF,
 * so follow-up questions in this session still see it (the provider caches
 * it). Older ones are sent as their stored form: a PDF's text, or "no longer
 * available — re-attach it". Nothing of this is in the stored history.
 */
export function withRecentImages(messages: ChatMessage[]): ChatMessage[] {
  let keptImages = 0
  let keptPdf = false
  const out = [...messages]
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]
    if (m.role !== 'user' || !m.attachments?.some((a) => a.kind === 'image' || a.kind === 'document')) continue
    const hasImage = m.attachments.some((a) => a.kind === 'image')
    const hasPdf = m.attachments.some((a) => a.kind === 'document')
    const keepImages = hasImage && keptImages < 2
    const keepPdf = hasPdf && !keptPdf
    if (hasImage && keepImages) keptImages++
    if (hasPdf && keepPdf) keptPdf = true
    if ((!hasImage || keepImages) && (!hasPdf || keepPdf)) continue
    out[i] = { ...m, attachments: m.attachments.map((a) => ((a.kind === 'image' && !keepImages) || (a.kind === 'document' && !keepPdf) ? attachmentForStorage(a) : a)) }
  }
  return out
}

/**
 * The chat request body within `maxBytes`: the recent attachments as
 * withRecentImages keeps them, then — oldest first — earlier messages'
 * bytes are dropped (sent as their stored form) until it fits. The newest
 * message's own files are never dropped silently: if they alone don't fit,
 * the result is `too_large` and nothing is sent.
 */
export function fitChatBody(
  messages: ChatMessage[],
  rest: Record<string, unknown>,
  maxBytes: number,
): { ok: true; body: string; dropped: number } | { ok: false; error: string } {
  let out = withRecentImages(messages)
  const serialize = () => JSON.stringify({ messages: out, ...rest })
  let body = serialize()
  let dropped = 0
  if (byteLength(body) <= maxBytes) return { ok: true, body, dropped }
  const lastUser = out.map((m) => m.role).lastIndexOf('user')
  for (let i = 0; i < out.length; i++) {
    if (i === lastUser) continue
    const m = out[i]
    if (m.role !== 'user' || !m.attachments?.some(carriesBytes)) continue
    out = out.map((x, j) => (j === i ? { ...x, attachments: x.attachments!.map((a) => (carriesBytes(a) ? attachmentForStorage(a) : a)) } : x))
    dropped++
    body = serialize()
    if (byteLength(body) <= maxBytes) return { ok: true, body, dropped }
  }
  return { ok: false, error: TOO_LARGE_MESSAGE }
}

/**
 * Files in upload requests of at most `maxBytes` each (a request is the
 * multipart body: the files plus a little framing). A single file over the
 * limit gets its own request (the host may refuse it: the 413 is explained).
 */
export function uploadBatches<T extends { size: number }>(files: T[], maxBytes: number, framing = 2_000): T[][] {
  const batches: T[][] = []
  let current: T[] = []
  let size = 0
  for (const f of files) {
    const add = f.size + framing
    if (current.length && size + add > maxBytes) { batches.push(current); current = []; size = 0 }
    current.push(f)
    size += add
  }
  if (current.length) batches.push(current)
  return batches
}
