/**
 * Material Symbols (rounded; the filled style where there is one, as Flutter's Icons.* draw — plus classic Material
 * Icons names Symbols renamed or dropped, emoji_events, card_giftcard …) beside lucide:
 * an icon value "material:<name>" (school, emoji_events …) or a field / format with icon_set "material"
 * holding the bare name. The path data ships with the app (public/icons/material-symbols-rounded.json,
 * fetched once, only when a Material icon is drawn — no CDN); lib/icons/material-names.generated.ts
 * lists the names (validation, the picker's search: import it only there).
 */

export const MATERIAL_PREFIX = 'material:'
export const MATERIAL_ICONS_URL = '/icons/material-symbols-rounded.json'
const NAME_RE = /^[a-z0-9_]{1,60}$/

/** The Material name of an icon value ("material:school" → "school"; with set "material" a bare name too), or null. */
export function materialName(value: string | null | undefined, set?: 'lucide' | 'material' | null): string | null {
  if (!value) return null
  const v = value.trim()
  if (v.startsWith(MATERIAL_PREFIX)) { const n = v.slice(MATERIAL_PREFIX.length); return NAME_RE.test(n) ? n : null }
  return set === 'material' && NAME_RE.test(v) ? v : null
}

/** A Material icon value as an icon name anywhere (the prefixed form). */
export const materialIcon = (name: string) => `${MATERIAL_PREFIX}${name}`

let names: Set<string> | null = null
/** Every Material name (loads the generated list: server checks, the picker). */
export async function materialNames(): Promise<Set<string>> {
  if (!names) names = new Set((await import('./material-names.generated')).MATERIAL_ICON_NAMES_PACKED.split(' '))
  return names
}

/** Search the Material names (the picker): prefix matches first, then contains. */
export async function searchMaterialIcons(query: string, limit = 96): Promise<string[]> {
  const all = [...await materialNames()]
  const q = query.toLowerCase().trim().replace(/[\s-]+/g, '_')
  if (!q) { const set = await materialNames(); return COMMON.filter((n) => set.has(n)).concat(all.filter((n) => !COMMON.includes(n))).slice(0, limit) }
  return all.filter((n) => n.includes(q)).sort((a, b) => Number(!a.startsWith(q)) - Number(!b.startsWith(q)) || a.length - b.length || a.localeCompare(b)).slice(0, limit)
}

/** Shown first in an empty search. */
const COMMON = ['emoji_events', 'school', 'star', 'favorite', 'local_fire_department', 'military_tech', 'workspace_premium', 'celebration', 'palette', 'brush', 'self_improvement', 'fitness_center', 'music_note', 'restaurant', 'local_florist', 'photo_camera', 'groups', 'person', 'event', 'schedule', 'home', 'settings', 'search', 'check_circle', 'bolt', 'trending_up', 'diamond', 'rocket_launch', 'handshake', 'thumb_up']
