import { z } from 'zod'

/**
 * App header backgrounds (pure, client-safe; __tests__/apps-header-background.test.ts):
 * the options behind nav.header_style beyond today's plain / tinted / band.
 * Stored in the app's nav JSON (nav.header_background, nav.header_height) —
 * no new column; drafts, versions, packages and the spec carry them.
 *
 *  - colored    a solid colour: `color` (default the app accent);
 *  - gradient   two colours and a direction (default accent → secondary);
 *  - banner     an image (nav.banner_url) with fit, position, an overlay
 *               tint (colour + opacity) and the text colour (auto / light / dark);
 *  - pattern    a subtle built-in pattern (dots, grid, diagonal) in `color`
 *               (default the accent) on a soft wash;
 *  - outline    no fill, a border in `color` (default the accent) with a
 *               width and corner radius.
 *
 * `text` (auto | light | dark) applies to the filled styles (colored,
 * gradient, banner); auto picks black or white by contrast with the fill
 * (lib/theme/legibility.ts onColor). nav.header_height (compact | normal |
 * tall) sizes every boxed header. Absent fields render exactly as before.
 * lib/apps/header-look.ts turns them into the header's CSS.
 */

const HEX_RE = /^#[0-9a-f]{6}$/i
const hex = z.string().regex(HEX_RE, 'A #rrggbb colour')

export const HEADER_GRADIENT_DIRECTIONS = ['to-right', 'to-left', 'to-bottom', 'to-top', 'to-bottom-right', 'to-top-right'] as const
export type HeaderGradientDirection = (typeof HEADER_GRADIENT_DIRECTIONS)[number]
export const HEADER_IMAGE_FITS = ['cover', 'contain'] as const
export const HEADER_IMAGE_POSITIONS = ['center', 'top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
export type HeaderImagePosition = (typeof HEADER_IMAGE_POSITIONS)[number]
export const HEADER_TEXT_MODES = ['auto', 'light', 'dark'] as const
export type HeaderTextMode = (typeof HEADER_TEXT_MODES)[number]
export const HEADER_PATTERNS = ['dots', 'grid', 'diagonal'] as const
export type HeaderPattern = (typeof HEADER_PATTERNS)[number]
export const HEADER_OUTLINE_RADII = ['none', 'sm', 'md', 'lg', 'xl'] as const
export type HeaderOutlineRadius = (typeof HEADER_OUTLINE_RADII)[number]
export const HEADER_HEIGHTS = ['compact', 'normal', 'tall'] as const
export type HeaderHeight = (typeof HEADER_HEIGHTS)[number]

export const HEADER_DIRECTION_LABELS: Record<HeaderGradientDirection, string> = {
  'to-right': 'Left to right', 'to-left': 'Right to left', 'to-bottom': 'Top to bottom', 'to-top': 'Bottom to top',
  'to-bottom-right': 'Diagonal ↘', 'to-top-right': 'Diagonal ↗',
}
export const HEADER_OUTLINE_RADIUS_PX: Record<HeaderOutlineRadius, number> = { none: 0, sm: 6, md: 12, lg: 16, xl: 24 }

export const headerBackgroundSchema = z.object({
  color: hex.nullable().optional().describe('colored: the header colour; pattern: the pattern colour; outline: the border colour. Default: the app accent'),
  gradient_from: hex.nullable().optional().describe('gradient: the first colour (default the accent)'),
  gradient_to: hex.nullable().optional().describe('gradient: the second colour (default the secondary colour, else a deeper accent)'),
  gradient_direction: z.enum(HEADER_GRADIENT_DIRECTIONS).optional().describe('gradient: to-right (default) | to-left | to-bottom | to-top | to-bottom-right | to-top-right'),
  image_fit: z.enum(HEADER_IMAGE_FITS).optional().describe('banner: cover (default, fills and crops) | contain (whole image)'),
  image_position: z.enum(HEADER_IMAGE_POSITIONS).optional().describe('banner: the part of the image kept in view — center (default), top, bottom, left, right, top-left, top-right, bottom-left, bottom-right'),
  overlay_color: hex.nullable().optional().describe('banner: a tint over the image so the title reads (#rrggbb)'),
  overlay_opacity: z.number().int().min(0).max(90).optional().describe('banner: the tint’s opacity, 0–90 % (default 40 with an overlay colour)'),
  text: z.enum(HEADER_TEXT_MODES).optional().describe('colored / gradient / banner: the title colour — auto (default: black or white by contrast) | light | dark'),
  pattern: z.enum(HEADER_PATTERNS).optional().describe('pattern: dots (default) | grid | diagonal'),
  border_width: z.number().int().min(1).max(6).optional().describe('outline: border width in px, 1–6 (default 2)'),
  border_radius: z.enum(HEADER_OUTLINE_RADII).optional().describe('outline: corners — none 0 | sm 6px | md 12px | lg 16px | xl 24px (default: the app corners)'),
}).strict()
export type HeaderBackground = z.infer<typeof headerBackgroundSchema>

/** The stored header background, or {} when absent / unreadable (never throws). */
export function readHeaderBackground(raw: unknown): HeaderBackground {
  const parsed = headerBackgroundSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : {}
}
