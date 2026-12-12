import { sniffContent } from '@/lib/forms/attachment-sniff'
import { stripImageMetadata } from '@/lib/forms/image-metadata'
import { cleanAppIconSvg } from './icon-svg'

/**
 * App media uploads (pure; __tests__/apps-media.test.ts): the checks an
 * uploaded app icon or header (banner) image passes before it is stored.
 *
 *  - icon     SVG, PNG or WebP, at most 512 KB, square (within 2%);
 *  - banner   PNG, JPEG, WebP or SVG, at most 2 MB.
 *
 * The type is decided by the content (the browser's type is only a hint and
 * must agree when given). SVGs are cleaned with the app icon sanitiser
 * (lib/apps/icon-svg.ts → lib/sanitize-svg.ts: scripts, handlers, external
 * references and non-raster data URLs removed); raster images have their
 * metadata stripped (EXIF / GPS, text chunks — lib/forms/image-metadata.ts).
 * Stored files are served by /files with nosniff and a sandboxing CSP and
 * are always drawn through <img> / CSS backgrounds, never inlined.
 */

export type AppMediaKind = 'icon' | 'banner'
export type AppMediaFormat = 'svg' | 'png' | 'jpeg' | 'webp'

export const APP_MEDIA_SPECS: Record<AppMediaKind, { formats: readonly AppMediaFormat[]; maxBytes: number; label: string }> = {
  icon: { formats: ['svg', 'png', 'webp'], maxBytes: 512 * 1024, label: 'SVG, PNG or WebP up to 512 KB, square' },
  banner: { formats: ['png', 'jpeg', 'webp', 'svg'], maxBytes: 2 * 1024 * 1024, label: 'PNG, JPEG, WebP up to 2 MB or SVG up to 512 KB' },
}

/** SVGs are sanitised with regular expressions: keep them small whatever the kind (a 2 MB SVG banner is refused). */
export const SVG_MAX_BYTES = 512 * 1024

export const MEDIA_CONTENT_TYPES: Record<AppMediaFormat, string> = { svg: 'image/svg+xml', png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }
export const MEDIA_EXTENSIONS: Record<AppMediaFormat, string> = { svg: 'svg', png: 'png', jpeg: 'jpg', webp: 'webp' }
const TYPE_FORMATS: Record<string, AppMediaFormat> = { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/webp': 'webp' }

/** Largest square deviation allowed for an icon (2%: 512×502 passes, 512×480 does not). */
export const SQUARE_TOLERANCE = 0.02

export type AppMediaResult =
  | { ok: true; format: AppMediaFormat; bytes: Uint8Array; contentType: string; ext: string; width: number | null; height: number | null }
  | { ok: false; error: string; status?: number }

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n))

/** Pixel size of a PNG, JPEG or WebP from its header (no decoding); null when it can't be read. */
export function rasterSize(bytes: Uint8Array, format: 'png' | 'jpeg' | 'webp'): { width: number; height: number } | null {
  try {
    if (format === 'png') {
      if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') return null
      return { width: u32be(bytes, 16), height: u32be(bytes, 20) }
    }
    if (format === 'webp') {
      if (bytes.length < 30) return null
      const chunk = ascii(bytes, 12, 4)
      if (chunk === 'VP8X') return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 }
      if (chunk === 'VP8L') {
        const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24]
        return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) }
      }
      if (chunk === 'VP8 ') return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff }
      return null
    }
    // JPEG: walk the segments to the first start-of-frame marker.
    let i = 2
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null
      const marker = bytes[i + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const len = u16be(bytes, i + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: u16be(bytes, i + 7), height: u16be(bytes, i + 5) }
      }
      i += 2 + len
    }
    return null
  } catch {
    return null
  }
}

/** The aspect (width / height) an SVG declares: its viewBox, else width / height attributes; null when neither. */
export function svgAspect(svg: string): number | null {
  const tag = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? ''
  const vb = /\bviewBox\s*=\s*["']\s*([-\d.eE]+)[\s,]+([-\d.eE]+)[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)\s*["']/i.exec(tag)
  if (vb) { const w = Number(vb[3]), h = Number(vb[4]); return w > 0 && h > 0 ? w / h : null }
  const w = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(tag), h = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(tag)
  if (w && h) { const a = Number(w[1]), b = Number(h[1]); return a > 0 && b > 0 ? a / b : null }
  return null
}

export function isSquare(aspect: number | null): boolean {
  return aspect === null || Math.abs(aspect - 1) <= SQUARE_TOLERANCE
}

const sizeLabel = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${Math.round(bytes / 1024)} KB`)

/**
 * Check an uploaded app icon or banner image: type by content (agreeing with
 * the browser's type when one is given), size, square (icons), then clean it
 * (SVG sanitised, raster metadata stripped). The bytes to store come back.
 */
export function validateAppMedia(kind: AppMediaKind, input: { type?: string | null; bytes: Uint8Array }, opts: { square?: boolean } = {}): AppMediaResult {
  const square = kind === 'icon' && opts.square !== false
  const spec = APP_MEDIA_SPECS[kind]
  const bytes = input.bytes
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return { ok: false, error: 'The file is empty' }
  if (bytes.byteLength > spec.maxBytes) return { ok: false, error: `${kind === 'icon' ? 'Icons' : 'Header images'} must be under ${sizeLabel(spec.maxBytes)}`, status: 413 }
  const sniffed = sniffContent(bytes)
  const format: AppMediaFormat | null = sniffed === 'svg' ? 'svg' : sniffed === 'png' ? 'png' : sniffed === 'jpeg' ? 'jpeg' : sniffed === 'webp' ? 'webp' : null
  const kindLabel = kind === 'icon' ? 'Upload an SVG, PNG or WebP icon' : 'Upload a PNG, JPEG, WebP or SVG image'
  if (!format || !spec.formats.includes(format)) return { ok: false, error: kindLabel }
  const declared = String(input.type ?? '').toLowerCase().split(';')[0].trim()
  if (declared && declared !== 'application/octet-stream' && TYPE_FORMATS[declared] !== format) return { ok: false, error: 'The file’s content doesn’t match its type' }
  if (format === 'svg') {
    if (bytes.byteLength > SVG_MAX_BYTES) return { ok: false, error: `SVG images must be under ${sizeLabel(SVG_MAX_BYTES)}`, status: 413 }
    const clean = cleanAppIconSvg(new TextDecoder().decode(bytes), SVG_MAX_BYTES)
    if (!clean) return { ok: false, error: 'That SVG could not be used (it is not a valid, safe SVG image)' }
    if (square && !isSquare(svgAspect(clean))) return { ok: false, error: 'Icons must be square (the SVG’s viewBox is not)' }
    return { ok: true, format, bytes: new TextEncoder().encode(clean), contentType: MEDIA_CONTENT_TYPES.svg, ext: 'svg', width: null, height: null }
  }
  const size = rasterSize(bytes, format)
  if (!size || !size.width || !size.height) return { ok: false, error: 'The file is not a valid image' }
  if (square && !isSquare(size.width / size.height)) return { ok: false, error: `Icons must be square (this one is ${size.width}×${size.height})` }
  const clean = stripImageMetadata(bytes, format).bytes
  return { ok: true, format, bytes: clean, contentType: MEDIA_CONTENT_TYPES[format], ext: MEDIA_EXTENSIONS[format], width: size.width, height: size.height }
}

/** Base64 of bytes (packages carry raster icons this way). */
export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/** Bytes of a base64 string, or null when it isn't base64. */
export function fromBase64(text: string): Uint8Array | null {
  const clean = String(text ?? '').replace(/\s+/g, '')
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null
  return new Uint8Array(Buffer.from(clean, 'base64'))
}
