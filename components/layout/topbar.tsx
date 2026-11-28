"use client"

import { UserMenu } from "./user-menu"
import { NotificationBell } from "./notification-bell"
import { JobsIndicator } from "@/components/jobs/jobs-indicator"
import { CommandTrigger } from "./global-search"
import { NewMenu } from "./new-menu"
import { TopbarBreadcrumbs } from "./topbar-breadcrumbs"

/**
 * The top bar (docs/design/ui-polish-spec.md §4.2): 48px (the theme's
 * topbarHeight overrides), panel background and a hairline. Left: the route's
 * breadcrumbs. Right: the ⌘K trigger, "+ New", background jobs,
 * notifications and the avatar menu. Phones: search is an icon, and the
 * menu Sheet opens from the tab bar's More tab (one menu button, not two —
 * an app's own navigation has its own button in the app header).
 */
interface TopbarProps {
  user: {
    display_name: string
    email: string
    avatar_url: string | null
  }
  /** The active workspace (null = "All organizations"), for the avatar menu's workspace switcher. */
  currentTenantId?: string | null
  /** @deprecated The menu Sheet opens from the tab bar's More tab; kept for callers. */
  onMenuClick?: () => void
}

export function Topbar({ user, currentTenantId = null }: TopbarProps) {
  return (
    <header className="themed-topbar flex h-[var(--theme-topbar-height)] shrink-0 items-center gap-2 border-b border-border-subtle px-3 md:gap-3 md:px-6">
      <TopbarBreadcrumbs />
      <div className="ml-auto flex shrink-0 items-center gap-1 md:gap-2">
        <CommandTrigger />
        <NewMenu />
        <JobsIndicator />
        <NotificationBell />
        <UserMenu user={user} currentTenantId={currentTenantId} />
      </div>
    </header>
  )
}
