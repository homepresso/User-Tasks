"use client"

import { GettingStartedLauncher } from "@/components/onboarding/getting-started/launcher"
import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import { useEffect } from "react"
import { ClipboardList, House, LayoutGrid, ListChecks, Menu, Settings, type LucideIcon } from "lucide-react"
import { NAV_ITEMS } from "@/lib/constants"
import { usePermissions } from "@/lib/permissions-context"
import { useIsManager } from "@/hooks/use-is-manager"
import type { Permission } from "@/lib/permissions"
import { cn } from "@/lib/utils"
import { SidebarAppsMenu } from "@/components/apps/apps-menu"
import { SidebarFavorites } from "@/components/apps/favorite-apps"
import { navIcon } from "./nav-icons"
import { SidebarNavItem, sidebarFocus } from "./sidebar-nav-item"
import { useNavGroupState } from "./sidebar"
import { useNavCounts } from "@/hooks/use-nav-counts"
import { formatNavBadge, navBadgeCount, navBadgeLabelWithUnread, navUnreadCount } from "@/lib/nav-badges"
import { Sheet, SheetContent } from "@/components/ui/sheet"
import { useExtensionBadgeCounts, useExtensionNav, mergeNavSections, mergeByOrder } from "@/components/extensions/extension-nav"
import { extensionLucide } from "@/components/extensions/ext-icon"
import { useMyApps } from "@/components/apps/use-apps"
import { activeMobileTab, mobileTabs, type MobileTabId } from "@/lib/mobile/tab-bar"

/**
 * Mobile navigation (< md only; docs/design/ui-polish-spec.md §5.18):
 *
 * - `MobileNavSheet`: the side menu as a 280px left Sheet, opened from the tab
 *   bar's More tab. Runtime destinations only (items flagged
 *   `mobileVisible` in NAV_ITEMS); builders and admin stay on desktop.
 * - `MobileTabBar`: the fixed bottom tab bar (Home · Tasks · Forms · Apps ·
 *   More), safe-area aware; More opens the Sheet.
 */

interface MobileNavItem {
  label: string
  href: string
  icon: string
  enabled: boolean
  mobileVisible?: boolean
  managerOnly?: boolean
  requiredPermission?: Permission
}

function useMobileNavItems(): readonly MobileNavItem[] {
  const { can } = usePermissions()
  const isManager = useIsManager(can('tasks.view_own'))
  const allItems: readonly MobileNavItem[] = NAV_ITEMS
  return allItems.filter((item) => {
    if (!item.mobileVisible) return false
    if (item.managerOnly && !isManager) return false
    return !item.requiredPermission || can(item.requiredPermission)
  })
}

interface MobileNavSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  user: { display_name: string; tenant: { name: string; branding: { logo_url?: string | null } | null } | null }
  currentTenantId: string | null
}

export function MobileNavSheet({ open, onOpenChange }: MobileNavSheetProps) {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const items = useMobileNavItems()
  const counts = useNavCounts()
  const { can } = usePermissions()
  const { folded, toggle } = useNavGroupState()
  // Extension nav items flagged `mobile` (runtime destinations), from every group and section.
  const extensionNav = useExtensionNav()
  const extensionItems = [...mergeByOrder([], extensionNav.byGroup.primary ?? []), ...mergeNavSections([], extensionNav).flatMap((s) => s.items)].filter((i) => i.mobile)
  const extensionBadges = useExtensionBadgeCounts(extensionItems)

  // Close whenever the route changes (link tapped, back button, etc.)
  useEffect(() => {
    onOpenChange(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, search])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        title="Menu"
        className={cn("themed-sidebar w-[280px] max-w-[85vw] border-[color:var(--theme-sidebar-border)] pt-[env(safe-area-inset-top)] md:hidden [&_h2]:text-[color:var(--theme-sidebar-text)]! [&_button[aria-label=Close]]:text-[color:var(--theme-sidebar-muted)]", sidebarFocus)}
      >
        <nav aria-label="Primary" className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <ul className="space-y-0.5">
            {items.map((item) => (
              <li key={item.href}>
                <SidebarNavItem
                  href={item.href}
                  label={item.label}
                  icon={navIcon(item.icon)}
                  badgeCount={navBadgeCount(counts, item.href)}
                  badgeTone={item.href === "/tasks" ? "accent" : "neutral"}
                  unreadCount={navUnreadCount(counts, item.href)}
                />
              </li>
            ))}
            {/* Forms this person can fill in or start, their drafts and submissions (one place: /forms). */}
            {can("forms.submit") && (
              <li><SidebarNavItem href="/fill" label="Forms" icon={ClipboardList} /></li>
            )}
            {/* Apps shared with this person (hidden when there are none). */}
            <li><SidebarAppsMenu collapsed={false} /></li>
            {extensionItems.map((item) => (
              <li key={item.key}>
                <SidebarNavItem
                  href={item.href}
                  label={item.label}
                  icon={typeof item.icon === "string" ? extensionLucide(item.icon) : item.icon}
                  badgeCount={extensionBadges.get(item.key)}
                />
              </li>
            ))}
          </ul>
          {/* Favourite apps (F2): tap an app's arrow for its pages. */}
          <SidebarFavorites collapsed={false} folded={!!folded.favorites} onToggleFolded={() => toggle("favorites")} />
          <ul className="mt-3 space-y-0.5 border-t border-[color:var(--theme-sidebar-border)] pt-3">
            <li><SidebarNavItem href="/settings" label="Profile and settings" icon={Settings} /></li>
          </ul>
          <p className="px-2 pt-4 text-xs text-[color:var(--theme-sidebar-muted)]">
            Builders, workspace settings and integrations are available on desktop.
          </p>
          <div className="mt-3 border-t border-[color:var(--theme-sidebar-border)] pt-3">
            <GettingStartedLauncher onOpen={() => onOpenChange(false)} />
          </div>
        </nav>
      </SheetContent>
    </Sheet>
  )
}

const TAB_ICONS: Record<MobileTabId, LucideIcon> = { home: House, tasks: ListChecks, forms: ClipboardList, apps: LayoutGrid, more: Menu }

/**
 * The bottom tab bar: Home · Tasks · Forms · Apps · More (lib/mobile/tab-bar.ts
 * has the layout and who sees which tab). More opens the menu Sheet with
 * everything else (My team, Task tracker, Reports, settings).
 */
export function MobileTabBar({ onMore, moreOpen = false }: { onMore: () => void; moreOpen?: boolean }) {
  const pathname = usePathname()
  const { can } = usePermissions()
  const { apps } = useMyApps()
  const tabs = mobileTabs({ can: (p) => can(p as Permission), appCount: apps.length })
  const current = activeMobileTab(pathname)
  const counts = useNavCounts()

  return (
    <nav
      className="themed-topbar fixed inset-x-0 bottom-0 z-40 border-t border-border-subtle pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:hidden"
      aria-label="Tabs"
      data-mobile-tabbar
    >
      <ul className="flex items-stretch justify-around">
        {tabs.map((tab) => {
          const active = tab.id === "more" ? moreOpen || current === "more" : current === tab.id && !moreOpen
          const Icon = TAB_ICONS[tab.id]
          // The Tasks tab is My tasks: its badge is the My tasks count.
          const count = tab.href ? navBadgeCount(counts, tab.href) : 0
          const unread = tab.href ? navUnreadCount(counts, tab.href) : 0
          const text = formatNavBadge(count)
          const cls = cn(
            "relative flex h-[calc(var(--ds-tabbar-h)-1px)] w-full min-w-0 flex-col items-center justify-center gap-0.5 px-1 transition-colors duration-[var(--ds-dur-fast)] active:bg-subtle",
            active ? "text-primary-text" : "text-fg-muted",
          )
          const inner = (
            <>
              {active && <span aria-hidden className="absolute inset-x-[30%] top-0 h-0.5 rounded-b-full bg-primary" />}
              <span className="relative">
                <Icon className="size-[22px]" strokeWidth={active ? 2.25 : 1.75} aria-hidden />
                {unread > 0 && (
                  // Unread tasks: the list rows' accent dot, at the icon's other corner.
                  <span aria-hidden data-nav-unread={formatNavBadge(unread)} className="absolute -left-1.5 -top-0.5 size-2 rounded-full bg-accent-text ring-2 ring-[color:var(--theme-topbar)]" />
                )}
                {text && (
                  <span aria-hidden data-nav-badge={text} className="num absolute -right-2.5 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-2xs font-semibold text-primary-fg">
                    {text}
                  </span>
                )}
              </span>
              <span className={cn("text-2xs", active ? "font-semibold" : "font-medium")}>{tab.label}</span>
            </>
          )
          return (
            <li key={tab.id} className="min-w-0 flex-1">
              {tab.href ? (
                <Link
                  href={tab.href}
                  className={cls}
                  aria-current={active ? "page" : undefined}
                  aria-label={count || unread ? navBadgeLabelWithUnread(tab.label, count, unread) : undefined}
                  data-mobile-tab={tab.id}
                >
                  {inner}
                </Link>
              ) : (
                <button type="button" className={cls} onClick={onMore} aria-haspopup="dialog" aria-expanded={moreOpen} data-mobile-tab={tab.id}>
                  {inner}
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
