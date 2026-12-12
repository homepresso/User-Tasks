import { describe, expect, it } from 'vitest'
import { APP_MEDIA_SPECS, SVG_MAX_BYTES, fromBase64, isSquare, rasterSize, svgAspect, toBase64, validateAppMedia } from '@/lib/apps/media'
import { cleanIconAsset } from '@/lib/portability/apps'
import { makeJpeg, makePng, makeWebp } from './fixtures/images'

/**
 * App media uploads (lib/apps/media.ts): custom app icons (square SVG / PNG /
 * WebP ≤ 512 KB) and header images (PNG / JPEG / WebP ≤ 2 MB, SVG ≤ 512 KB) —
 * type by content, size limits, squareness, SVG sanitising and raster
 * metadata stripping; the package icon asset check (cleanIconAsset).
 */

const enc = (s: string) => new TextEncoder().encode(s)
const SQUARE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>'

describe('app media: sizes from headers', () => {
  it('reads PNG, WebP and JPEG dimensions without decoding', () => {
    expect(rasterSize(makePng(512, 256), 'png')).toEqual({ width: 512, height: 256 })
    expect(rasterSize(makeWebp(300, 300), 'webp')).toEqual({ width: 300, height: 300 })
    expect(rasterSize(makeJpeg(1600, 400), 'jpeg')).toEqual({ width: 1600, height: 400 })
  })

  it('reads an SVG aspect from its viewBox, else width / height', () => {
    expect(svgAspect('<svg viewBox="0 0 48 24"></svg>')).toBe(2)
    expect(svgAspect('<svg width="32px" height="32"></svg>')).toBe(1)
    expect(svgAspect('<svg></svg>')).toBeNull()
    expect(isSquare(1.015)).toBe(true)
    expect(isSquare(1.1)).toBe(false)
    expect(isSquare(null)).toBe(true)
  })
})

describe('app media: icons', () => {
  it('accepts square SVG, PNG and WebP', () => {
    for (const [bytes, format] of [[enc(SQUARE_SVG), 'svg'], [makePng(128, 128), 'png'], [makeWebp(64, 64), 'webp']] as const) {
      const r = validateAppMedia('icon', { bytes })
      expect(r.ok, format).toBe(true)
      if (r.ok) expect(r.format).toBe(format)
    }
  })

  it('refuses non-square icons, JPEG icons and other files', () => {
    const wide = validateAppMedia('icon', { bytes: makePng(512, 256) })
    expect(wide).toMatchObject({ ok: false })
    expect(!wide.ok && wide.error).toMatch(/square.*512×256/)
    expect(validateAppMedia('icon', { bytes: enc('<svg viewBox="0 0 48 24"><path/></svg>') })).toMatchObject({ ok: false })
    expect(validateAppMedia('icon', { bytes: makeJpeg(64, 64) })).toMatchObject({ ok: false })
    expect(validateAppMedia('icon', { bytes: enc('<html><script>x</script></html>') })).toMatchObject({ ok: false })
    expect(validateAppMedia('icon', { bytes: new Uint8Array() })).toMatchObject({ ok: false, error: 'The file is empty' })
  })

  it('enforces 512 KB with a 413', () => {
    const big = new Uint8Array(APP_MEDIA_SPECS.icon.maxBytes + 1)
    big.set(makePng(64, 64))
    expect(validateAppMedia('icon', { bytes: big })).toMatchObject({ ok: false, status: 413 })
  })

  it('checks the declared type against the content', () => {
    expect(validateAppMedia('icon', { type: 'image/svg+xml', bytes: makePng(32, 32) })).toMatchObject({ ok: false })
    expect(validateAppMedia('icon', { type: 'image/png', bytes: makePng(32, 32) }).ok).toBe(true)
    expect(validateAppMedia('icon', { type: 'application/octet-stream', bytes: makePng(32, 32) }).ok).toBe(true)
  })

  it('sanitises SVG icons (scripts, handlers, external references)', () => {
    const r = validateAppMedia('icon', { bytes: enc('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)"><script>alert(2)</script><image href="https://evil.example/x.png"/><path fill="url(https://evil.example/p)" d="M0 0"/></svg>') })
    expect(r.ok).toBe(true)
    const text = r.ok ? new TextDecoder().decode(r.bytes) : ''
    expect(text).toMatch(/^<svg/)
    expect(text).not.toMatch(/script|onload|evil\.example|<\?xml/i)
  })

  it('strips PNG metadata', () => {
    const r = validateAppMedia('icon', { bytes: makePng(64, 64, { text: 'GPS 1.2,3.4' }) })
    expect(r.ok).toBe(true)
    expect(r.ok && new TextDecoder().decode(r.bytes)).not.toContain('GPS')
  })
})

describe('app media: header images', () => {
  it('accepts wide PNG / JPEG / WebP up to 2 MB and SVG up to 512 KB', () => {
    expect(validateAppMedia('banner', { bytes: makeJpeg(1600, 400) })).toMatchObject({ ok: true, format: 'jpeg', ext: 'jpg', width: 1600, height: 400 })
    expect(validateAppMedia('banner', { bytes: makePng(1200, 300) }).ok).toBe(true)
    expect(validateAppMedia('banner', { bytes: enc('<svg viewBox="0 0 400 100"><rect width="400" height="100"/></svg>') }).ok).toBe(true)
    const big = new Uint8Array(APP_MEDIA_SPECS.banner.maxBytes + 1); big.set(makePng(10, 10))
    expect(validateAppMedia('banner', { bytes: big })).toMatchObject({ ok: false, status: 413 })
    const bigSvg = enc(`<svg viewBox="0 0 1 1">${' '.repeat(SVG_MAX_BYTES)}</svg>`)
    expect(validateAppMedia('banner', { bytes: bigSvg })).toMatchObject({ ok: false, status: 413 })
  })

  it('refuses GIFs, HTML and broken images', () => {
    expect(validateAppMedia('banner', { bytes: enc('GIF89a....') })).toMatchObject({ ok: false })
    expect(validateAppMedia('banner', { bytes: enc('<!doctype html><html></html>') })).toMatchObject({ ok: false })
    expect(validateAppMedia('banner', { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]) })).toMatchObject({ ok: false, error: 'The file is not a valid image' })
  })
})

describe('package icon assets', () => {
  it('cleans SVG markup and base64 rasters; refuses anything else', () => {
    expect(cleanIconAsset({ id: 'x', name: 'S', tint: true, svg: SQUARE_SVG })).toMatchObject({ format: 'svg', ext: 'svg' })
    expect(cleanIconAsset({ id: 'x', name: 'P', tint: false, format: 'png', data: toBase64(makePng(64, 64)) })).toMatchObject({ format: 'png', ext: 'png', contentType: 'image/png' })
    expect(cleanIconAsset({ id: 'x', name: 'J', tint: false, data: toBase64(makeJpeg(64, 64)) })).toBeNull()
    expect(cleanIconAsset({ id: 'x', name: 'B', tint: false, data: 'not base64!' })).toBeNull()
    expect(cleanIconAsset({ id: 'x', name: 'H', tint: false, svg: '<html>no</html>' })).toBeNull()
    // Icons uploaded before the square rule still travel.
    expect(cleanIconAsset({ id: 'x', name: 'W', tint: false, svg: '<svg viewBox="0 0 48 24"><path/></svg>' })).not.toBeNull()
  })

  it('base64 round trip', () => {
    const png = makePng(8, 8)
    expect(fromBase64(toBase64(png))).toEqual(png)
    expect(fromBase64('')).toBeNull()
  })
})
