import { customIconId } from './icon-svg'
import { LUCIDE_ICONS_PACKED } from './lucide-icon-names.generated'

/**
 * Every built-in icon name an app, page, widget, button, tile, tab or menu
 * entry may use (pure, client-safe). components/apps/app-icon.tsx draws them
 * (APP_ICONS + WIDGET_ICONS); __tests__/apps-polish.test.ts keeps the two
 * lists in step. Uploaded icons are `svg:<uuid>` tokens. Anything else
 * would silently fall back to the grid icon, so the app spec compiler
 * rejects it in plain language (lib/apps/spec.ts).
 *
 * Beyond the built-in set, any icon of the installed lucide set is
 * accepted by its PascalCase name (Trash2, RotateCcw, UserX …): those are
 * loaded on demand (components/apps/app-icon.tsx). The list is generated
 * from lucide-react (scripts/lucide-icon-names.mjs) so a name is checked
 * against the icons that really exist.
 */
export const BUILTIN_ICON_NAMES: readonly string[] = [
  'Activity', 'AlarmClock', 'AppWindow', 'ArrowRightLeft', 'Bell', 'BookOpen', 'Bot', 'Briefcase', 'BriefcaseBusiness', 'Building2', 'Calculator',
  'Calendar', 'CalendarClock', 'CalendarDays', 'ChartColumn', 'ChartColumnStacked', 'ChartPie', 'ChartSpline', 'ChevronsUpDown', 'CircleCheck', 'CircleHelp',
  'ClipboardCheck', 'ClipboardList', 'Cog', 'Columns3', 'Contact', 'DollarSign', 'Download', 'FileBarChart', 'FileInput', 'FilePen', 'FilePlus',
  'Files', 'FileText', 'Filter', 'Flag', 'Folder', 'Gauge', 'GitCommitVertical', 'Globe', 'GraduationCap', 'Grid2x2', 'Grid3x3', 'Hand', 'HardHat',
  'Heading', 'Headphones', 'HeartPulse', 'History', 'Hourglass', 'House', 'IdCard', 'Image', 'Inbox', 'KeyRound', 'Landmark', 'LayoutDashboard',
  'LayoutGrid', 'LayoutPanelTop', 'LifeBuoy', 'Link', 'ListChecks', 'ListFilter', 'ListTodo', 'Lock', 'Mail', 'MapPin', 'Megaphone', 'MessageSquare',
  'Minus', 'MousePointerClick', 'Network', 'OctagonAlert', 'Package', 'PanelLeft', 'PanelsTopLeft', 'PanelTop', 'Play', 'Plus', 'Receipt', 'Rocket',
  'Puzzle', 'Rss', 'Scale', 'Search', 'Settings', 'Sheet', 'Shield', 'ShoppingCart', 'Space', 'SquareKanban', 'Star', 'Table', 'TableProperties', 'Tag',
  'Target', 'Text', 'TextCursorInput', 'Timer', 'TrendingUp', 'Trophy', 'Truck', 'Type', 'UserPlus', 'UserRound', 'Users', 'UsersRound', 'Video', 'Wrench', 'Zap',
]
const KNOWN = new Map(BUILTIN_ICON_NAMES.map((n) => [n.toLowerCase(), n]))
const EXACT = new Set(BUILTIN_ICON_NAMES)

const kebab = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase()
let lucide: Map<string, string> | null = null
let lucideLower: Map<string, string> | null = null
/** Every lucide icon name → its lucide-react/dynamic key (decoded once, on first use). */
export function lucideIcons(): ReadonlyMap<string, string> {
  if (!lucide) {
    lucide = new Map()
    for (const entry of LUCIDE_ICONS_PACKED.split(' ')) {
      const eq = entry.indexOf('=')
      if (eq < 0) lucide.set(entry, kebab(entry))
      else lucide.set(entry.slice(0, eq), entry.slice(eq + 1))
    }
  }
  return lucide
}

/** The lucide-react/dynamic key for a lucide icon name that isn't built in ("Trash2" → "trash"), or null. */
export function lucideIconKey(value: string | null | undefined): string | null {
  if (!value || EXACT.has(value)) return null
  return lucideIcons().get(value) ?? null
}

/** A built-in or lucide icon name (exact case: the app draws it by that name) or an uploaded icon token. */
export function isKnownIcon(value: string): boolean {
  return EXACT.has(value) || !!customIconId(value) || lucideIcons().has(value) || isMaterialIconValue(value)
}

/** A Material icon value by its form ("material:school"); the name itself is checked where the names are loaded (lib/icons/material.ts materialNames). */
export function isMaterialIconValue(value: string): boolean {
  return /^material:[a-z0-9_]{1,60}$/.test(value)
}

/** The exact icon name for a differently-cased one ("house" → "House", "trash-2" → "Trash2"), or null. */
export function canonicalIcon(value: string): string | null {
  const built = KNOWN.get(value.toLowerCase())
  if (built) return built
  if (!lucideLower) lucideLower = new Map([...lucideIcons().keys()].map((n) => [n.toLowerCase(), n]))
  return lucideLower.get(value.toLowerCase().replace(/[-_\s]/g, '')) ?? null
}

/** Up to n icon names that look like `value` (for "did you mean"): built-in first, then the rest of lucide. */
export function similarIcons(value: string, n = 6): string[] {
  const v = value.toLowerCase().replace(/[^a-z0-9]/g, '')
  const builtin = similarBuiltinIcons(value, n)
  if (!v) return builtin
  const close = (k: string) => k.startsWith(v) || (v.length >= 3 && k.includes(v)) || (k.length >= 4 && v.startsWith(k))
  const extra = [...lucideIcons().keys()].filter((name) => !EXACT.has(name) && close(name.toLowerCase())).sort((a, b) => a.length - b.length)
  const strong = builtin.filter((name) => close(name.toLowerCase()))
  return [...new Set([...strong, ...extra, ...builtin])].slice(0, n)
}

/** Search every icon name (built-in first) — the icon picker's search. */
export function searchIcons(query: string, limit = 96): string[] {
  const q = query.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!q) return [...BUILTIN_ICON_NAMES].slice(0, limit)
  const hit = (name: string) => name.toLowerCase().includes(q)
  const built = BUILTIN_ICON_NAMES.filter(hit)
  const rest = [...lucideIcons().keys()].filter((name) => !EXACT.has(name) && hit(name))
    .sort((a, b) => Number(!a.toLowerCase().startsWith(q)) - Number(!b.toLowerCase().startsWith(q)) || a.length - b.length || a.localeCompare(b))
  return [...built, ...rest].slice(0, limit)
}

function similarBuiltinIcons(value: string, n: number): string[] {
  const v = value.toLowerCase().replace(/[^a-z0-9]/g, '')
  const score = (name: string) => {
    const k = name.toLowerCase()
    if (k.includes(v) || v.includes(k)) return 0
    let common = 0
    for (let i = 0; i < Math.min(k.length, v.length); i++) if (k[i] === v[i]) common++; else break
    return 10 - common
  }
  return [...BUILTIN_ICON_NAMES].sort((a, b) => score(a) - score(b)).slice(0, n)
}
