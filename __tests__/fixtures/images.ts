/** Minimal image files for upload tests: valid headers / chunk structure, no real pixels. */

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  out.set([...type].map((c) => c.charCodeAt(0)), 4)
  out.set(data, 8)
  return out // CRC left zero (not checked by the code under test)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

/** A PNG of the given size, optionally with a tEXt metadata chunk. */
export function makePng(width: number, height: number, opts: { text?: string } = {}): Uint8Array {
  const ihdr = new Uint8Array(13)
  const v = new DataView(ihdr.buffer)
  v.setUint32(0, width); v.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 6
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)]
  if (opts.text) parts.push(chunk('tEXt', new TextEncoder().encode(`Comment\0${opts.text}`)))
  parts.push(chunk('IDAT', new Uint8Array([0, 0, 0, 0])), chunk('IEND', new Uint8Array()))
  return concat(parts)
}

/** A WebP (VP8X) of the given size. */
export function makeWebp(width: number, height: number): Uint8Array {
  const body = new Uint8Array(18)
  body.set([...'VP8X'].map((c) => c.charCodeAt(0)), 0)
  new DataView(body.buffer).setUint32(4, 10, true)
  const w = width - 1, h = height - 1
  body.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 12)
  body.set([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 15)
  const header = new Uint8Array(12)
  header.set([0x52, 0x49, 0x46, 0x46])
  new DataView(header.buffer).setUint32(4, body.length + 4, true)
  header.set([0x57, 0x45, 0x42, 0x50], 8)
  return concat([header, body])
}

/** A baseline JPEG header with an SOF0 of the given size. */
export function makeJpeg(width: number, height: number): Uint8Array {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0, 0, 1, 0, 1, 0, 0, ...sof, 0xff, 0xd9])
}
