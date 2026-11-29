/**
 * Open / closed state of the workflow designer's config panel sections
 * (components/automations/config-section.tsx).
 *
 * Each section has a default (Task open, Advanced closed…). Only the
 * person's own choices are stored, per browser in localStorage like the
 * palette groups (lib/palette-collapse.ts): `{ "user_task.advanced": true }`
 * means they opened a section that starts closed. Keys are
 * `<scope>.<section id>`, the scope being the node type, so "Advanced" on a
 * User Task and on an HTTP request are remembered separately.
 */

export type SectionMap = Record<string, boolean>

export const CONFIG_SECTIONS_STORAGE_KEY = 'usertasks:designer-config-sections:v1'

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function sectionKey(scope: string | undefined, id: string): string {
  return scope ? `${scope}.${id}` : id
}

/** Whether a section shows open: the stored choice, else its default. */
export function isSectionOpen(map: SectionMap, key: string, defaultOpen: boolean): boolean {
  const saved = map[key]
  return typeof saved === 'boolean' ? saved : defaultOpen
}

/** The map after toggling one section. A choice equal to the default is dropped (keeps storage small). */
export function toggleSection(map: SectionMap, key: string, defaultOpen: boolean): SectionMap {
  const next = !isSectionOpen(map, key, defaultOpen)
  const out: SectionMap = { ...map }
  if (next === defaultOpen) delete out[key]
  else out[key] = next
  return out
}

/** Read the stored map; anything unreadable (no storage, private mode, junk) → every section at its default. */
export function loadSectionMap(storage: StorageLike | null | undefined): SectionMap {
  try {
    const raw = storage?.getItem(CONFIG_SECTIONS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: SectionMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === 'boolean') out[k] = v
    return out
  } catch {
    return {}
  }
}

export function saveSectionMap(storage: StorageLike | null | undefined, map: SectionMap): boolean {
  try {
    if (!storage) return false
    storage.setItem(CONFIG_SECTIONS_STORAGE_KEY, JSON.stringify(map))
    return true
  } catch {
    return false
  }
}

/** A collapsed section's one-line summary: the non-empty parts joined with " · ". */
export function joinSummary(...parts: Array<string | null | undefined | false>): string {
  return parts.map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean).join(' · ')
}
