import { displayLabel } from './labels'
import { encodePanels, type Panel, type PanelTarget } from './panels'
import { filterParam } from './widgets'
import type { AppMenuItem, AppMenuLeaf, OpenMode } from './schema'
import { formAppPath } from '@/lib/forms/form-paths'

/**
 * An app's navigation as search entries (pure; lib/services/search.ts via
 * lib/services/apps.ts listAppsWithNavigation, __tests__/global-search-apps.test.ts).
 *
 * The input is the navigation as the viewer may use it — the pages they may
 * open and the menu after presentMenu (lib/apps/governance.ts) — so every
 * entry here is one the app shell would show them. Entries mirror the app
 * shell (components/apps/app-page-view.tsx navItems, nav-menu.tsx useActivate):
 *  - pages shown in the menu, then the menu's own entries (groups flattened,
 *    the innermost group's label kept as `group`);
 *  - a page entry links to the page (with its filter values); a page entry
 *    pointing at a page the viewer can't open is dropped;
 *  - a link opens its address, a tasks view /tasks?view=…;
 *  - a form, report, record or workflow opened in a panel links to the app
 *    with that panel open (?panel=…, as the panel stack restores it), and
 *    one opened by navigation links where the app shell would go.
 * Parameters worked out when an entry is clicked (page / form params) are not
 * known here: the entry opens without them. Duplicates (same address) are
 * listed once; at most `cap` entries.
 */

export interface NavSearchEntry {
  /** Stable within the app (page slug or menu path). */
  key: string
  label: string
  /** The menu group (innermost) the entry sits in, or null. */
  group: string | null
  href: string
  /** page (a page of the app, or a menu entry opening one), or the menu entry's kind. */
  kind: 'page' | Exclude<AppMenuLeaf['kind'], 'divider' | 'heading'>
}

export interface NavSearchApp {
  slug: string
  home_page: string | null
  /** Pages the viewer may open (hidden: not in the menu, opened from buttons / panels). */
  pages: ReadonlyArray<{ slug: string; title: string; hidden?: boolean }>
  /** The menu as the viewer may use it (presented). */
  menu: readonly AppMenuItem[]
}

export const NAV_SEARCH_CAP = 40

type Leaf = Exclude<AppMenuLeaf, { kind: 'divider' } | { kind: 'heading' }>
type PanelMode = Panel['mode']
const PANEL_MODES: readonly string[] = ['modal', 'panel_right', 'panel_left', 'sheet', 'fullscreen']

const appPath = (slug: string, page?: string | null) => `/apps/${encodeURIComponent(slug)}${page ? `/${encodeURIComponent(page)}` : ''}`

function pageHref(slug: string, page: string, filters?: Record<string, string> | null): string {
  const qs = new URLSearchParams(Object.entries(filters ?? {}).map(([k, v]) => [filterParam(k), v])).toString()
  return `${appPath(slug, page)}${qs ? `?${qs}` : ''}`
}

/** The app with one panel open (the app shell's ?panel= address). */
function panelHref(app: NavSearchApp, target: PanelTarget, mode: PanelMode, width: OpenMode['width']): string {
  const encoded = encodePanels([{ key: 'p0', target, mode, width, motion: 'auto' }])
  return `${appPath(app.slug, app.home_page)}${encoded ? `?panel=${encodeURIComponent(encoded)}` : ''}`
}

function leafHref(app: NavSearchApp, leaf: Leaf, pageSlugs: ReadonlySet<string>): string | null {
  const mode = leaf.kind !== 'url' && leaf.kind !== 'tasks' ? leaf.open_mode?.mode ?? null : null
  const inPanel = (fallback: PanelMode): PanelMode => (mode && PANEL_MODES.includes(mode) ? mode as PanelMode : fallback)
  const width = (fallback: OpenMode['width']): OpenMode['width'] => (leaf.kind !== 'url' && leaf.kind !== 'tasks' ? leaf.open_mode?.width ?? fallback : fallback)
  const navigates = mode === 'navigate' || mode === 'tab'
  switch (leaf.kind) {
    case 'page': return pageSlugs.has(leaf.page_slug) ? pageHref(app.slug, leaf.page_slug, leaf.filters) : null
    case 'url': return leaf.url
    case 'tasks': return `/tasks?view=${encodeURIComponent(leaf.view)}`
    case 'form': {
      // A form opened "as a page" (no open mode set) navigates to the form, as the app shell does.
      if (navigates || (!mode && leaf.open === 'page')) return formAppPath(leaf.form_id)
      return panelHref(app, { t: 'form', id: leaf.form_id }, inPanel('modal'), width('md'))
    }
    case 'report': return navigates ? `/reports/${encodeURIComponent(leaf.report_id)}` : panelHref(app, { t: 'report', id: leaf.report_id }, inPanel('panel_right'), width('lg'))
    case 'record': return navigates ? `/data/${encodeURIComponent(leaf.table_id)}` : panelHref(app, { t: 'record', table: leaf.table_id, row: leaf.row_id ?? null }, inPanel('panel_right'), width('md'))
    // A workflow's start form only opens in a panel.
    case 'workflow': return panelHref(app, { t: 'workflow', id: leaf.workflow_id }, inPanel('modal'), width('md'))
  }
}

export function navSearchEntries(app: NavSearchApp, cap = NAV_SEARCH_CAP): NavSearchEntry[] {
  const out: NavSearchEntry[] = []
  const seen = new Set<string>()
  const pageSlugs = new Set(app.pages.map((p) => p.slug))
  const labels = { pages: app.pages }
  const add = (entry: NavSearchEntry) => {
    if (out.length >= cap || !entry.label.trim() || seen.has(entry.href)) return
    seen.add(entry.href)
    out.push(entry)
  }
  for (const p of app.pages) {
    if (p.hidden) continue
    add({ key: `page:${p.slug}`, label: p.title, group: null, href: pageHref(app.slug, p.slug), kind: 'page' })
  }
  const leaf = (item: AppMenuLeaf, key: string, group: string | null) => {
    if (item.kind === 'divider' || item.kind === 'heading') return
    const href = leafHref(app, item, pageSlugs)
    if (!href) return
    add({ key, label: displayLabel(item, labels), group, href, kind: item.kind })
  }
  app.menu.forEach((m, i) => {
    if (m.kind !== 'group') return leaf(m, `menu:${i}`, null)
    m.items.forEach((child, j) => {
      if (child.kind !== 'group') return leaf(child, `menu:${i}.${j}`, m.label || null)
      child.items.forEach((sub, k) => leaf(sub, `menu:${i}.${j}.${k}`, child.label || m.label || null))
    })
  })
  return out
}
