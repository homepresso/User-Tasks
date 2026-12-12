/**
 * Shrinks an image in the browser before it is attached to an Agent message
 * (B1). Phone photos and Retina screenshots are several MB; sent as base64
 * they push the upload or the chat request over the host's body limit
 * (Vercel: 4.5 MB → 413). Vision models scale images down to about 1568 px
 * on the long edge anyway, so nothing they can read is lost.
 *
 * - Already small (≤ maxBytes and ≤ maxEdge): the original file is kept.
 * - Transparent PNG / WebP: stays PNG (lossless, keeps the transparency).
 * - Otherwise: WebP where the browser encodes it (sharper small text in
 *   screenshots), else JPEG, at quality 0.85 then 0.75.
 * - Still too large: the long edge shrinks by 20% steps (never below 512 px).
 *
 * The pixel work goes through an `ImageCodec` (canvas in the browser), so the
 * decisions are testable without a DOM.
 */

export const IMAGE_SHRINK = {
  /** Long edge the vision models scale to. */
  maxEdge: 1568,
  /** Target size of one image after shrinking. */
  maxBytes: 1_500_000,
  /** Smallest long edge tried before giving up on the byte target. */
  minEdge: 512,
  qualities: [0.85, 0.75] as readonly number[],
} as const

const SHRINKABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** A decoded image: its size, whether any pixel is transparent, and an encoder at a given size. */
export interface DecodedImage {
  width: number
  height: number
  hasAlpha(): boolean
  /** Encode at `width`×`height`; the Blob's type is what the browser produced (it may ignore an unsupported type). */
  encode(width: number, height: number, type: string, quality?: number): Promise<Blob | null>
  close?(): void
}

export interface ImageCodec {
  decode(file: Blob): Promise<DecodedImage | null>
}

/** `width`×`height` scaled so the long edge is at most `maxEdge` (never enlarged). */
export function scaledSize(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const long = Math.max(width, height)
  if (long <= maxEdge || long <= 0) return { width, height }
  const k = maxEdge / long
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

function renamed(name: string, type: string): string {
  const ext = EXT[type] ?? 'img'
  const base = name.replace(/\.[^./\\]+$/, '') || 'image'
  return `${base}.${ext}`
}

/**
 * The file to upload for `file`: the original when it isn't a shrinkable
 * image or is already small, else a smaller re-encoding. Never throws (an
 * image that can't be decoded is sent as it is; the server re-checks).
 */
export async function shrinkImageFile(file: File, codec: ImageCodec | null = browserImageCodec()): Promise<File> {
  if (!codec || !SHRINKABLE.has(file.type)) return file
  let img: DecodedImage | null = null
  try {
    img = await codec.decode(file)
    if (!img || !img.width || !img.height) return file
    if (file.size <= IMAGE_SHRINK.maxBytes && Math.max(img.width, img.height) <= IMAGE_SHRINK.maxEdge) return file
    const lossless = file.type !== 'image/jpeg' && img.hasAlpha()
    let best: Blob | null = null
    // Lossy: WebP until the browser shows it can't encode it (it returns PNG), then JPEG.
    let lossyType = 'image/webp'
    for (let edge: number = IMAGE_SHRINK.maxEdge; ; edge = Math.round(edge * 0.8)) {
      const size = scaledSize(img.width, img.height, Math.max(edge, IMAGE_SHRINK.minEdge))
      const qualities: ReadonlyArray<number | undefined> = lossless ? [undefined] : IMAGE_SHRINK.qualities
      for (const quality of qualities) {
        const type = lossless ? 'image/png' : lossyType
        let blob = await img.encode(size.width, size.height, type, quality)
        if (blob && !lossless && blob.type !== type && type === 'image/webp') {
          lossyType = 'image/jpeg'
          blob = await img.encode(size.width, size.height, lossyType, quality)
        }
        if (!blob || (!lossless && blob.type !== lossyType)) continue
        if (!best || blob.size < best.size) best = blob
        if (blob.size <= IMAGE_SHRINK.maxBytes) return new File([blob], renamed(file.name, blob.type), { type: blob.type, lastModified: file.lastModified })
      }
      if (edge <= IMAGE_SHRINK.minEdge) break
    }
    // Best effort: the smallest encoding, if it is smaller than the original.
    if (best && best.size < file.size) return new File([best], renamed(file.name, best.type), { type: best.type, lastModified: file.lastModified })
    return file
  } catch {
    return file
  } finally {
    img?.close?.()
  }
}

/** The canvas codec (browser only; null where there is no canvas, e.g. on the server). */
export function browserImageCodec(): ImageCodec | null {
  if (typeof window === 'undefined' || typeof createImageBitmap !== 'function') return null
  const canvas = (w: number, h: number): { ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null; toBlob: (type: string, q?: number) => Promise<Blob | null> } => {
    if (typeof OffscreenCanvas === 'function') {
      const c = new OffscreenCanvas(w, h)
      return { ctx: c.getContext('2d'), toBlob: (type, quality) => c.convertToBlob({ type, quality }).catch(() => null) }
    }
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    return { ctx: c.getContext('2d'), toBlob: (type, quality) => new Promise((resolve) => c.toBlob((b) => resolve(b), type, quality)) }
  }
  return {
    async decode(file) {
      const bitmap = await createImageBitmap(file).catch(() => null)
      if (!bitmap) return null
      return {
        width: bitmap.width,
        height: bitmap.height,
        hasAlpha() {
          // A small copy is enough to find transparent areas.
          const { width, height } = scaledSize(bitmap.width, bitmap.height, 256)
          const { ctx } = canvas(width, height)
          if (!ctx) return true
          ctx.drawImage(bitmap, 0, 0, width, height)
          const data = ctx.getImageData(0, 0, width, height).data
          for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true
          return false
        },
        async encode(width, height, type, quality) {
          const { ctx, toBlob } = canvas(width, height)
          if (!ctx) return null
          ctx.imageSmoothingQuality = 'high'
          if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height) }
          ctx.drawImage(bitmap, 0, 0, width, height)
          return toBlob(type, quality)
        },
        close: () => bitmap.close(),
      }
    },
  }
}
