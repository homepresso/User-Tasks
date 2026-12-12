import { z } from 'zod'

/**
 * The app colour roles' schema (pure; no runtime dependencies beyond zod so
 * lib/apps/brand.ts can use it): see lib/apps/color-roles.ts.
 */

const HEX_RE = /^#[0-9a-f]{6}$/i
export const COLOR_TOKENS = ['accent', 'secondary', 'neutral'] as const
export type ColorToken = (typeof COLOR_TOKENS)[number]

const tokenOrHex = z.union([z.string().regex(HEX_RE, 'A #rrggbb colour'), z.enum(COLOR_TOKENS)])
const modeValue = z.union([tokenOrHex, z.object({ light: tokenOrHex, dark: tokenOrHex.optional() }).strict()])
const textValue = z.union([z.literal('auto'), modeValue])
export type ColorRoleValue = z.infer<typeof modeValue>
export type TextRoleValue = z.infer<typeof textValue>

export type RoleKind = 'surface' | 'border' | 'mark' | 'fill' | 'text'

/** Every role: its group (the designer's sections), kind (how dark is derived) and label. */
export const COLOR_ROLES = {
  header_text: { group: 'header', kind: 'text', label: 'Header title', on: 'header' },
  header_icon: { group: 'header', kind: 'fill', label: 'Header icon tile' },
  nav_bg: { group: 'navigation', kind: 'surface', label: 'Menu background' },
  nav_text: { group: 'navigation', kind: 'text', label: 'Menu text', on: 'nav_bg' },
  nav_active_bg: { group: 'navigation', kind: 'surface', label: 'Active item background' },
  nav_active_text: { group: 'navigation', kind: 'text', label: 'Active item text', on: 'nav_active_bg' },
  nav_hover_bg: { group: 'navigation', kind: 'surface', label: 'Hover background' },
  page_bg: { group: 'page', kind: 'surface', label: 'Page background' },
  card_bg: { group: 'page', kind: 'surface', label: 'Card background' },
  card_border: { group: 'page', kind: 'border', label: 'Card border' },
  button_bg: { group: 'buttons', kind: 'fill', label: 'Primary button' },
  button_text: { group: 'buttons', kind: 'text', label: 'Primary button text', on: 'button_bg' },
  button_secondary: { group: 'buttons', kind: 'mark', label: 'Secondary / outline buttons', on: 'card_bg' },
  link: { group: 'buttons', kind: 'mark', label: 'Links', on: 'card_bg' },
  tab_active: { group: 'buttons', kind: 'mark', label: 'Active tab' },
  focus_ring: { group: 'buttons', kind: 'mark', label: 'Focus ring' },
  kpi_icon: { group: 'data', kind: 'mark', label: 'KPI icon', on: 'kpi_icon_bg', icon: true },
  kpi_icon_bg: { group: 'data', kind: 'surface', label: 'KPI icon background' },
  status_success: { group: 'data', kind: 'mark', label: 'Success' },
  status_warning: { group: 'data', kind: 'mark', label: 'Warning' },
  status_danger: { group: 'data', kind: 'mark', label: 'Danger' },
  status_info: { group: 'data', kind: 'mark', label: 'Info' },
  status_neutral: { group: 'data', kind: 'mark', label: 'Neutral' },
  table_header_bg: { group: 'data', kind: 'surface', label: 'Table header' },
  table_header_text: { group: 'data', kind: 'text', label: 'Table header text', on: 'table_header_bg' },
  table_row_hover: { group: 'data', kind: 'surface', label: 'Row hover' },
  table_row_selected: { group: 'data', kind: 'surface', label: 'Selected row' },
} as const satisfies Record<string, { group: string; kind: RoleKind; label: string; on?: string; icon?: boolean }>

export type ColorRole = keyof typeof COLOR_ROLES
export const COLOR_ROLE_KEYS = Object.keys(COLOR_ROLES) as ColorRole[]
export const COLOR_GROUPS = [
  { id: 'header', label: 'Header' }, { id: 'navigation', label: 'Navigation' }, { id: 'page', label: 'Page' },
  { id: 'buttons', label: 'Buttons, links and focus' }, { id: 'data', label: 'Data: KPIs, status, tables' },
] as const
export const MAX_CHART_COLORS = 8

const roleShape = Object.fromEntries(COLOR_ROLE_KEYS.map((k) => {
  const r = COLOR_ROLES[k]
  return [k, (r.kind === 'text' ? textValue : modeValue).optional().describe(`${r.label}${r.kind === 'text' ? ' (auto: black or white by contrast)' : ''}`)]
})) as Record<ColorRole, z.ZodOptional<typeof modeValue> | z.ZodOptional<typeof textValue>>

export const colorRolesSchema = z.object({
  ...roleShape,
  chart: z.array(modeValue).min(1).max(MAX_CHART_COLORS).optional().describe('Chart series colours in order (up to 8); the default palette fills the rest'),
}).strict()
export type ColorRoles = z.infer<typeof colorRolesSchema>

/** The stored roles, or {} when absent / unreadable (never throws). */
export function readColorRoles(raw: unknown): ColorRoles {
  const parsed = colorRolesSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : {}
}

