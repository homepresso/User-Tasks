import { sanitizeSvg } from '@/lib/sanitize-svg'

/**
 * Custom app icons (uploaded SVG, PNG or WebP; pure, __tests__/apps-icons.test.ts).
 *
 * An icon value is a built-in icon name (lucide) or `svg:<uuid>` — an icon
 * from the workspace's uploaded-icon library (the token keeps its historic
 * `svg:` prefix for PNG and WebP icons too; lib/apps/media.ts checks raster
 * uploads: square, ≤ 512 KB, metadata stripped). SVG uploads are cleaned with the
 * repo's SVG sanitiser (lib/sanitize-svg.ts) plus the extra rules below,
 * stored through the storage provider and always drawn through <img> or a
 * CSS mask (never inlined), served by /files with nosniff and a sandboxing
 * CSP (lib/storage/serve.ts).
 */

/** Largest uploaded icon (SVG, PNG or WebP). */
export const APP_ICON_MAX_BYTES = 512 * 1024
export const MAX_LIBRARY_ICONS = 200
const SVG_TOKEN_RE = /^svg:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export function customIconId(value: string | null | undefined): string | null {
  const m = SVG_TOKEN_RE.exec(String(value ?? ''))
  return m ? m[1].toLowerCase() : null
}

export function customIconToken(id: string): string {
  return `svg:${id}`
}

/**
 * A safe SVG from an upload, or null: the shared parser-based sanitiser
 * (lib/sanitize-svg.ts: allowlisted SVG elements and attributes only, local
 * #refs only, no style / scripts / external or data: references) with the
 * icon size cap. Whitespace between tags is collapsed.
 */
export function cleanAppIconSvg(raw: string, maxBytes = APP_ICON_MAX_BYTES): string | null {
  if (!raw || raw.length > maxBytes) return null
  const clean = sanitizeSvg(raw, maxBytes)
  return clean ? clean.replace(/>\s+</g, '><') : null
}
