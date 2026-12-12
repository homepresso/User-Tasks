/**
 * B1: Agent attachments stay under the host's request limit — images are
 * shrunk in the browser (≈1568 px, ≤ 1.5 MB, PNG kept for transparency),
 * the chat body drops older files first, uploads are split, and a 413 reads
 * as plain language.
 */
import { describe, expect, it } from 'vitest'
import { IMAGE_SHRINK, scaledSize, shrinkImageFile, type DecodedImage, type ImageCodec } from '@/lib/assistants/image-downscale'
import {
  DEFAULT_MAX_REQUEST_BYTES, SELF_HOSTED_MAX_REQUEST_BYTES, TOO_LARGE_MESSAGE, TOO_LARGE_UPLOAD,
  byteLength, fitChatBody, maxRequestBytes, requestErrorText, uploadBatches, withRecentImages,
} from '@/lib/assistants/chat-body'
import type { ChatAttachment, ChatMessage } from '@/lib/assistants/types'

/** A codec whose encoded size is bytes-per-pixel × pixels (quality lowers it), recording what it was asked. */
function fakeCodec(opts: { width: number; height: number; alpha?: boolean; webp?: boolean; bytesPerPixel?: number }) {
  const calls: Array<{ width: number; height: number; type: string; quality?: number }> = []
  const codec: ImageCodec = {
    async decode(): Promise<DecodedImage> {
      return {
        width: opts.width,
        height: opts.height,
        hasAlpha: () => Boolean(opts.alpha),
        async encode(width, height, type, quality) {
          calls.push({ width, height, type, quality })
          const produced = type === 'image/webp' && opts.webp === false ? 'image/png' : type
          const bpp = (opts.bytesPerPixel ?? 0.5) * (produced === 'image/png' ? 3 : (quality ?? 1))
          return new Blob([new Uint8Array(Math.round(width * height * bpp))], { type: produced })
        },
      }
    },
  }
  return { codec, calls }
}

const file = (bytes: number, type: string, name = 'photo.png') => new File([new Uint8Array(bytes)], name, { type })

describe('image shrinking', () => {
  it('scaledSize caps the long edge and never enlarges', () => {
    expect(scaledSize(4032, 3024, 1568)).toEqual({ width: 1568, height: 1176 })
    expect(scaledSize(1000, 3000, 1568)).toEqual({ width: 523, height: 1568 })
    expect(scaledSize(800, 600, 1568)).toEqual({ width: 800, height: 600 })
  })

  it('a small image is kept as it is (no re-encoding)', async () => {
    const { codec, calls } = fakeCodec({ width: 1200, height: 800 })
    const f = file(400_000, 'image/jpeg', 'a.jpg')
    expect(await shrinkImageFile(f, codec)).toBe(f)
    expect(calls).toEqual([])
  })

  it('a phone photo becomes ≤ 1.5 MB at 1568 px, WebP when the browser encodes it', async () => {
    const { codec, calls } = fakeCodec({ width: 4032, height: 3024, webp: true })
    const out = await shrinkImageFile(file(6_000_000, 'image/jpeg', 'IMG_1.jpeg'), codec)
    expect(out.size).toBeLessThanOrEqual(IMAGE_SHRINK.maxBytes)
    expect(out.type).toBe('image/webp')
    expect(out.name).toBe('IMG_1.webp')
    expect(calls[0]).toMatchObject({ width: 1568, height: 1176, quality: 0.85 })
  })

  it('falls back to JPEG where WebP is not supported', async () => {
    const { codec } = fakeCodec({ width: 4000, height: 3000, webp: false })
    const out = await shrinkImageFile(file(5_000_000, 'image/png', 'shot.png'), codec)
    expect(out.type).toBe('image/jpeg')
    expect(out.name).toBe('shot.jpg')
  })

  it('a transparent PNG stays PNG, shrinking the size until it fits', async () => {
    const { codec, calls } = fakeCodec({ width: 3000, height: 3000, alpha: true, bytesPerPixel: 0.3 })
    const out = await shrinkImageFile(file(5_000_000, 'image/png', 'logo.png'), codec)
    expect(out.type).toBe('image/png')
    expect(out.size).toBeLessThanOrEqual(IMAGE_SHRINK.maxBytes)
    expect(calls.every((c) => c.type === 'image/png')).toBe(true)
    expect(calls.length).toBeGreaterThan(1)
  })

  it('other files and undecodable images are left alone', async () => {
    const pdf = file(3_000_000, 'application/pdf', 'a.pdf')
    expect(await shrinkImageFile(pdf, fakeCodec({ width: 1, height: 1 }).codec)).toBe(pdf)
    const broken: ImageCodec = { decode: async () => null }
    const img = file(3_000_000, 'image/png')
    expect(await shrinkImageFile(img, broken)).toBe(img)
    expect(await shrinkImageFile(img, null)).toBe(img)
  })
})

const image = (name: string, kb: number): ChatAttachment => ({ name, mime_type: 'image/png', size: kb * 1024, kind: 'image', data_url: `data:image/png;base64,${'A'.repeat(kb * 1024)}` })
const user = (content: string, attachments?: ChatAttachment[]): ChatMessage => ({ role: 'user', content, ...(attachments ? { attachments } : {}) })
const reply = (content: string): ChatMessage => ({ role: 'assistant', content })

describe('chat body size guard', () => {
  it('the server announces its limit: 4 MB on Vercel, the route ceiling elsewhere, an override when set', () => {
    expect(maxRequestBytes({ VERCEL: '1' })).toBe(DEFAULT_MAX_REQUEST_BYTES)
    expect(maxRequestBytes({})).toBe(SELF_HOSTED_MAX_REQUEST_BYTES)
    expect(maxRequestBytes({ ASSISTANT_MAX_REQUEST_BYTES: '8000000', VERCEL: '1' })).toBe(8_000_000)
  })

  it('fits as it is when small', () => {
    const r = fitChatBody([user('hi')], { turn_id: 't' }, DEFAULT_MAX_REQUEST_BYTES)
    expect(r).toMatchObject({ ok: true, dropped: 0 })
    if (r.ok) expect(JSON.parse(r.body)).toEqual({ messages: [user('hi')], turn_id: 't' })
  })

  it('drops the older image bytes first and keeps the newest message\'s image', () => {
    const msgs = [user('one', [image('a.png', 2500)]), reply('ok'), user('two', [image('b.png', 2500)]), reply('ok'), user('three', [image('c.png', 2500)])]
    const r = fitChatBody(msgs, {}, 4_000_000)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(byteLength(r.body)).toBeLessThanOrEqual(4_000_000)
    const sent = JSON.parse(r.body).messages as ChatMessage[]
    expect(sent[4].attachments![0].kind).toBe('image')
    // withRecentImages already turned the oldest into its stored form; the guard dropped the second.
    expect(sent[0].attachments![0].kind).toBe('unavailable')
    expect(sent[2].attachments![0].kind).toBe('unavailable')
    expect(r.dropped).toBe(1)
  })

  it('refuses with a plain message when the newest files alone are too large', () => {
    const r = fitChatBody([user('big', [image('huge.png', 5000)])], {}, 4_000_000)
    expect(r).toEqual({ ok: false, error: TOO_LARGE_MESSAGE })
  })

  it('withRecentImages keeps image bytes for the last two image messages only', () => {
    const msgs = [user('1', [image('a.png', 1)]), user('2', [image('b.png', 1)]), user('3', [image('c.png', 1)])]
    expect(withRecentImages(msgs).map((m) => m.attachments![0].kind)).toEqual(['unavailable', 'image', 'image'])
  })

  it('uploads are split to stay under the limit', () => {
    const files = [{ size: 1_500_000 }, { size: 1_500_000 }, { size: 1_500_000 }, { size: 300_000 }]
    expect(uploadBatches(files, 4_000_000).map((b) => b.length)).toEqual([2, 2])
    expect(uploadBatches([{ size: 9_000_000 }], 4_000_000)).toHaveLength(1)
  })

  it('a 413 reads as plain language (the host\'s HTML page never shows)', () => {
    expect(requestErrorText(413, null, 'x')).toBe(TOO_LARGE_UPLOAD)
    expect(requestErrorText(413, '<html>413 FUNCTION_PAYLOAD_TOO_LARGE</html>', 'x')).toBe(TOO_LARGE_UPLOAD)
    expect(requestErrorText(413, null, 'x', TOO_LARGE_MESSAGE)).toBe(TOO_LARGE_MESSAGE)
    expect(requestErrorText(413, 'The conversation is too long — start a new conversation', 'x')).toBe('The conversation is too long — start a new conversation')
    expect(requestErrorText(500, null, 'The files could not be read (500)')).toBe('The files could not be read (500)')
  })
})
