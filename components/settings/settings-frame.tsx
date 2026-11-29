"use client"

import { useEffect, useRef, useState, type ComponentType } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import {
  Accessibility,
  Frame,
  Blocks,
  BadgeCheck,
  CircleCheckBig,
  Boxes,
  Brush,
  Tags,
  Building2,
  Globe,
  Inbox,
  GitBranch,
  Key,
  KeyRound,
  Network,
  Package,
  Palette,
  Plug,
  Radio,
  ScanText,
  ScrollText,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
  User,
  UserPlus,
  UsersRound,
  Wand2,
  Gauge,
  Ruler,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { Select } from "@/components/ui/select"
import { usePermissions } from "@/lib/permissions-context"
import type { Permission } from "@/lib/permissions"
import { canViewInfrastructureAction } from "@/app/actions/infrastructure"
import { queryAccessAction } from "@/app/actions/query-settings"
import { settingsTourId } from "@/lib/onboarding/tours"
import { hasExtensions } from "@/lib/extensions/registry"
import { resolveSettingsPages } from "@/lib/extensions/ui"
import { useExtensionResolveContext } from "@/components/extensions/extensions-provider"
import { extensionLucide } from "@/components/extensions/ext-icon"

/**
 * The Settings frame (§5.14): a 200px grouped sub-nav beside the page, which
 * fills the canvas. Narrow pages (forms) cap their content at 720px; pages
 * that are tables or editors use the full width. The theme designer is an
 * editor with its own live preview, so it takes the whole canvas and links
 * back with a breadcrumb instead.
 */

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>

export interface SettingsNavItem {
  label: string
  href: string
  icon: Icon
  /** Visible with this permission. */
  permission?: Permission
  /** Shown to every member (the page itself is read-only without edit rights). */
  everyone?: boolean
  /** Instance admins only (INSTANCE_ADMIN_EMAILS), whatever their workspace role. */
  instanceAdmin?: boolean
  /** Settings → Query: `permission` when self-hosted, instance admins only in the cloud edition. */
  queryAccess?: boolean
}

export interface SettingsNavGroup {
  label: string
  items: SettingsNavItem[]
}

export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    label: "Account",
    items: [
      { label: "Profile", href: "/settings", icon: User, everyone: true },
      { label: "Preferences", href: "/settings?tab=preferences", icon: SlidersHorizontal, everyone: true },
    ],
  },
  {
    label: "Workspace",
    items: [
      { label: "General", href: "/settings?tab=general", icon: Palette, permission: "settings.view" },
      { label: "Theme", href: "/settings/theme", icon: Brush, permission: "settings.view" },
      { label: "Tags", href: "/settings/tags", icon: Tags, permission: "settings.view" },
      { label: "Forms", href: "/settings?tab=forms", icon: Accessibility, permission: "settings.view" },
      { label: "Sign-in page", href: "/settings?tab=sign-in", icon: KeyRound, permission: "settings.view" },
      { label: "Task completion", href: "/settings?tab=task-completion", icon: CircleCheckBig, permission: "settings.view" },
      { label: "Organizations", href: "/settings?tab=organizations", icon: Building2, everyone: true },
      { label: "Members & invites", href: "/settings/invitations", icon: UserPlus, permission: "team.invite" },
      // The editor lives with the Organization page (import / export, org units, people attributes).
      { label: "Organization structure", href: "/org/manage", icon: Network, permission: "org.manage" },
    ],
  },
  {
    label: "Security",
    items: [
      { label: "Governance", href: "/settings/governance", icon: Shield, permission: "team.change_roles" },
      { label: "SSO & directory", href: "/settings/sso", icon: KeyRound, permission: "settings.view" },
      { label: "API keys", href: "/settings/api-keys", icon: Key, permission: "settings.manage_api_keys" },
      { label: "OAuth apps", href: "/settings/oauth-apps", icon: Boxes, permission: "settings.manage_api_keys" },
      { label: "Trusted embedding", href: "/settings/embedding", icon: Frame, permission: "settings.view" },
    ],
  },
  {
    label: "Developers",
    items: [
      { label: "Webhooks", href: "/settings/webhooks", icon: Globe, permission: "settings.manage_webhooks" },
      { label: "MCP", href: "/settings/mcp", icon: Plug, permission: "settings.view" },
      { label: "GitHub sync", href: "/settings/github-sync", icon: GitBranch, permission: "sync.view" },
      { label: "Log export", href: "/settings/log-export", icon: Radio, permission: "observability.view" },
      { label: "Live logs", href: "/settings/logs", icon: ScrollText, permission: "settings.view" },
    ],
  },
  {
    label: "Infrastructure",
    items: [
      { label: "Agent", href: "/settings/assistants", icon: Sparkles, permission: "assistants.manage" },
      { label: "Document OCR", href: "/settings/document-ocr", icon: ScanText, permission: "settings.view" },
      { label: "Query", href: "/settings/query", icon: Gauge, queryAccess: true },
      { label: "Setup wizard", href: "/settings/setup", icon: Wand2, instanceAdmin: true },
      { label: "On-premises gateways", href: "/settings/gateways", icon: Network, permission: "integrations.view" },
      { label: "Infrastructure", href: "/settings/infrastructure", icon: Server, instanceAdmin: true },
      { label: "Limits", href: "/settings/limits", icon: Ruler, instanceAdmin: true },
      { label: "Workspace DNS", href: "/settings/workspace-dns", icon: Globe, instanceAdmin: true },
      { label: "Licence", href: "/settings/licence", icon: BadgeCheck, instanceAdmin: true },
      { label: "Packages", href: "/settings/packages", icon: Package, permission: "packages.view" },
      { label: "Gallery review", href: "/settings/gallery-review", icon: UsersRound, instanceAdmin: true },
      { label: "Requests", href: "/settings/requests", icon: Inbox, instanceAdmin: true },
    ],
  },
]

/** The in-page tabs of /settings and their aliases (old links use ?tab=appearance). */
export const SETTINGS_TABS = ["profile", "preferences", "general", "forms", "sign-in", "task-completion", "organizations"] as const
export type SettingsTab = (typeof SETTINGS_TABS)[number]
export function settingsTabFrom(raw: string | null): SettingsTab {
  if (raw === "appearance") return "general"
  return (SETTINGS_TABS as readonly string[]).includes(raw ?? "") ? (raw as SettingsTab) : "profile"
}

/** Pages whose content is a form get the 720px reading width; the rest fill the column. */
const NARROW = new Set(["/settings", "/settings/document-ocr", "/settings/query", "/settings/assistants", "/settings/invitations", "/settings/webhooks", "/settings/sso"])
/** Editors that take the whole canvas, without the sub-nav. */
const FULL_BLEED = new Set(["/settings/theme"])

function isActive(item: SettingsNavItem, pathname: string, tab: SettingsTab): boolean {
  const [path, query] = item.href.split("?")
  if (path !== pathname) return path !== "/settings" && pathname.startsWith(`${path}/`)
  if (path !== "/settings") return true
  const itemTab = query ? settingsTabFrom(new URLSearchParams(query).get("tab")) : "profile"
  return itemTab === tab
}

/**
 * Settings → Extensions (only in a build with extensions) and the settings
 * pages extensions contribute, each in its declared group (an existing group
 * label, or a new group after the core ones), filtered by their guards.
 */
function useExtensionSettingsNav(): SettingsNavGroup[] {
  const { can } = usePermissions()
  const ctx = useExtensionResolveContext()
  if (!hasExtensions()) return []
  const groups = new Map<string, SettingsNavItem[]>()
  if (can("settings.view")) groups.set("Infrastructure", [{ label: "Extensions", href: "/settings/extensions", icon: Blocks, permission: "settings.view" }])
  for (const page of resolveSettingsPages(ctx)) {
    const items = groups.get(page.group) ?? []
    items.push({ label: page.label, href: `/settings/extensions/${page.extensionId}/${page.id}`, icon: extensionLucide(page.icon), everyone: true })
    groups.set(page.group, items)
  }
  return [...groups].map(([label, items]) => ({ label, items }))
}

function useVisibleGroups(): SettingsNavGroup[] {
  const { can } = usePermissions()
  const [instanceAdmin, setInstanceAdmin] = useState(false)
  const [queryVisible, setQueryVisible] = useState(false)
  const extensionGroups = useExtensionSettingsNav()
  useEffect(() => {
    let live = true
    canViewInfrastructureAction().then((ok) => { if (live) setInstanceAdmin(ok) }).catch(() => undefined)
    queryAccessAction().then((a) => { if (live) setQueryVisible(a.canView) }).catch(() => undefined)
    return () => { live = false }
  }, [])
  const core = SETTINGS_NAV.map((group) => ({
    ...group,
    items: [...group.items, ...(extensionGroups.find((g) => g.label === group.label)?.items ?? [])],
  }))
  const extra = extensionGroups.filter((g) => !SETTINGS_NAV.some((c) => c.label === g.label))
  return [...core, ...extra].map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      if (item.instanceAdmin) return instanceAdmin
      if (item.queryAccess) return queryVisible
      if (item.everyone) return true
      return Boolean(item.permission && can(item.permission))
    }),
  })).filter((group) => group.items.length > 0)
}

export function SettingsFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/settings"
  const params = useSearchParams()
  const router = useRouter()
  const tab = settingsTabFrom(params.get("tab"))
  const groups = useVisibleGroups()
  const navRef = useRef<HTMLElement>(null)
  const activeHref = groups.flatMap((g) => g.items).find((i) => isActive(i, pathname, tab))?.href
  // The page (and this frame) mounts afresh on each navigation: bring the chosen item into the
  // nav's own view, so picking one low in the list doesn't leave it scrolled out of sight.
  useEffect(() => {
    const nav = navRef.current
    const link = nav?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!nav || !link || nav.scrollHeight <= nav.clientHeight) return
    // The nav's own scroll only (scrollIntoView would also move the page).
    const top = link.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop
    if (top < nav.scrollTop || top + link.offsetHeight > nav.scrollTop + nav.clientHeight) nav.scrollTop = Math.max(0, top - nav.clientHeight / 2)
  }, [activeHref])

  if (FULL_BLEED.has(pathname)) return <>{children}</>

  const narrow = NARROW.has(pathname)
  const all = groups.flatMap((g) => g.items.map((i) => ({ ...i, group: g.label })))
  const current = all.find((i) => isActive(i, pathname, tab))

  return (
    <div className="flex gap-8 max-md:flex-col max-md:gap-4">
      {/* Mobile: one Select for the whole tree. */}
      <div className="md:hidden">
        <Select
          aria-label="Settings section"
          value={current?.href ?? ""}
          onChange={(e) => router.push(e.target.value)}
        >
          {current == null && <option value="">Settings</option>}
          {groups.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.items.map((i) => <option key={i.href} value={i.href}>{i.label}</option>)}
            </optgroup>
          ))}
        </Select>
      </div>

      {/* Sticky, and never taller than the visible column: the nav scrolls on its own under the pointer
          (and hands the wheel back to the page at its ends: no overscroll-contain), so its lower
          groups are reachable without first scrolling the page to the bottom (customer report, Nov 2026). */}
      <nav ref={navRef} aria-label="Settings" data-settings-nav
        className="w-[200px] shrink-0 self-start max-md:hidden md:sticky md:top-0 md:max-h-[calc(100dvh-var(--theme-topbar-height)-3rem)] md:overflow-y-auto md:[scrollbar-width:thin]">
        <p className="mb-3 px-2 text-base font-semibold text-fg">Settings</p>
        <div className="space-y-4">
          {groups.map((g) => (
            <div key={g.label}>
              <p className="mb-1 px-2 text-xs font-medium text-fg-muted">{g.label}</p>
              <ul className="space-y-px">
                {g.items.map((item) => {
                  const active = isActive(item, pathname, tab)
                  const Icon = item.icon
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        data-tour={settingsTourId(item.href)}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex h-[var(--ds-nav-item-h)] items-center gap-2 rounded-md px-2 text-ui",
                          "transition-colors duration-[var(--ds-dur-fast)] ease-[var(--ds-ease-standard)]",
                          active ? "bg-muted font-medium text-fg" : "text-fg-muted hover:bg-subtle hover:text-fg",
                        )}
                      >
                        <Icon className="size-4 shrink-0" aria-hidden />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      </nav>

      <div className={cn("min-w-0 flex-1", narrow && "max-w-[720px]")}>{children}</div>
    </div>
  )
}
