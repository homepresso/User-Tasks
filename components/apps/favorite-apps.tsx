"use client"

import { useId, useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ExternalLink, GripVertical, MoreHorizontal, Star, StarOff } from "lucide-react"
import { Popover } from "@/components/ui/popover"
import { Tooltip } from "@/components/ui/tooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { sidebarItemClass, sidebarMuted } from "@/components/layout/sidebar-nav-item"
import { dropFavorite, entryIsActive, groupEntries, isExternalHref, moveFavorite, type FavoriteApp, type FavoriteAppSummary } from "@/lib/apps/favorites"
import type { NavSearchEntry } from "@/lib/apps/nav-search"
import { toastError } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { AppIconTile } from "./app-icon"
import { appHref, useAppNav, useFavoriteAppActions, useFavoriteApps, useFavoriteReportActions, useFavoritesMenu } from "./use-apps"
import { favoriteKey, type FavoriteMenuItem } from "@/lib/favorites/menu"
import { FavoriteReportRow, RailFavoriteReport } from "@/components/reports/favorite-reports"

/**
 * Favourite apps (F2): the star toggle (Apps page cards, the Apps menu rows,
 * the app header) and the side menu's Favourites section — each favourite
 * app (and favourite report: components/reports/favorite-reports.tsx), in
 * the person's order, expanding to its navigation (read when
 * expanded: the same access-filtered entries and links as global search;
 * panel entries open the app with ?panel=…). Drag to reorder, or Move up /
 * Move down in the row's menu; Remove in place. Apps the person can no
 * longer open are not listed (the server filters them).
 */

const accent = "text-[color:var(--theme-sidebar-accent,var(--theme-primary))]"

/** The star: filled when the app is a favourite. Hidden without apps access or before the migration. */
export function FavoriteAppStar({ app, className, size = 14, tone = "default", withLabel = false }: {
  app: FavoriteAppSummary
  className?: string
  size?: number
  /** default (cards, panels, headers) or sidebar (on the themed side menu). */
  tone?: "default" | "sidebar"
  /** Show "Favourite" / "Add to favourites" beside the icon. */
  withLabel?: boolean
}) {
  const { favorites, enabled, migrationPending, loading } = useFavoriteApps()
  const { toggle } = useFavoriteAppActions()
  if (!enabled || migrationPending || loading) return null
  const on = favorites.some((f) => f.id === app.id)
  const label = on ? `Remove ${app.name} from favourites` : `Add ${app.name} to favourites`
  const onClick = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const error = await toggle(app, !on)
    if (error) toastError("Favourite apps", error)
  }
  const button = (
    <button type="button" onClick={onClick} aria-pressed={on} aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm p-1 transition-colors duration-[var(--ds-dur-fast)]",
        tone === "sidebar" ? cn("hover:bg-[var(--sidebar-hover-bg)]", on ? accent : sidebarMuted) : cn("hover:bg-muted", on ? "text-warning" : "text-fg-muted hover:text-fg"),
        withLabel && "px-2 text-xs font-medium",
        className,
      )}
      data-favorite-app-star={app.slug} data-favorite={on ? "true" : "false"}>
      <Star style={{ width: size, height: size }} fill={on ? "currentColor" : "none"} aria-hidden />
      {withLabel && <span>{on ? "Favourite" : "Add to favourites"}</span>}
    </button>
  )
  return withLabel ? button : <Tooltip content={on ? "Favourite — click to remove" : "Add to favourites"}>{button}</Tooltip>
}

/**
 * The side menu section: favourite apps and favourite reports in one list,
 * in the person's order (drag, or Move up / Move down, across both kinds).
 * `folded` / `onToggleFolded`: the section's own collapsed state (remembered
 * with the other menu groups). Collapsed menu (icon rail): one tile per
 * favourite, opening a popover (an app's navigation; a report's Open / Open
 * in new tab / Remove). The mobile More sheet renders it uncollapsed.
 */
export function SidebarFavorites({ collapsed, folded = false, onToggleFolded }: { collapsed: boolean; folded?: boolean; onToggleFolded?: () => void }) {
  const items = useFavoritesMenu()
  const appActions = useFavoriteAppActions()
  const reportActions = useFavoriteReportActions()
  const listId = useId()
  const [dragging, setDragging] = useState<string | null>(null)
  if (!items.length) return null

  const keys = items.map((f) => favoriteKey(f.kind, f.id))
  const report = (error: string | null) => { if (error) toastError("Favourites", error) }
  const reorder = (next: string[]) => { if (next.join() !== keys.join()) void reportActions.reorder(next).then(report) }
  const remove = (item: FavoriteMenuItem) => {
    if (item.kind === "app") void appActions.toggle(item, false).then(report)
    else void reportActions.toggle(item, false).then(report)
  }

  if (collapsed) {
    return (
      <section aria-label="Favourites" className="mt-3 border-t border-[color:var(--theme-sidebar-border)] pt-3" data-favorite-apps="rail">
        <ul className="space-y-0.5">
          {items.map((item) => (
            <li key={favoriteKey(item.kind, item.id)} data-favorite-kind={item.kind}>
              {item.kind === "app"
                ? <RailFavorite app={item} onRemove={() => remove(item)} />
                : <RailFavoriteReport report={item} onRemove={() => remove(item)} />}
            </li>
          ))}
        </ul>
      </section>
    )
  }

  return (
    <section aria-labelledby={`${listId}-label`} className="mt-6" data-favorite-apps="menu">
      <button type="button" id={`${listId}-label`} onClick={onToggleFolded} aria-expanded={!folded} aria-controls={listId}
        className={cn("mb-1 flex h-6 w-full items-center gap-1 rounded-md px-2 text-2xs font-medium hover:text-[color:var(--theme-sidebar-text)]", sidebarMuted)}
        data-nav-group="favorites">
        <span className="flex-1 text-left">Favourites</span>
        <ChevronDown className={cn("size-3 transition-transform duration-[var(--ds-dur-fast)]", folded && "-rotate-90")} aria-hidden />
      </button>
      {!folded && (
        <ul id={listId} className="space-y-0.5">
          {items.map((item, index) => {
            const key = favoriteKey(item.kind, item.id)
            const first = index === 0
            const last = index === items.length - 1
            const onMove = (delta: -1 | 1) => reorder(moveFavorite(keys, key, delta))
            return (
              <li key={key}
                draggable
                onDragStart={(e) => { setDragging(key); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", key) }}
                onDragOver={(e) => { if (dragging && dragging !== key) { e.preventDefault(); e.dataTransfer.dropEffect = "move" } }}
                onDrop={(e) => { e.preventDefault(); if (dragging) reorder(dropFavorite(keys, dragging, key)); setDragging(null) }}
                onDragEnd={() => setDragging(null)}
                className={cn(dragging === key && "opacity-50")}
                data-favorite-kind={item.kind}
                {...(item.kind === "app" ? { "data-favorite-app": item.slug } : { "data-favorite-report": item.id })}>
                {item.kind === "app"
                  ? <FavoriteRow app={item} first={first} last={last}
                      onToggle={() => void appActions.setExpanded(item.id, !item.expanded).then(report)}
                      onMove={onMove} onRemove={() => remove(item)} />
                  : <FavoriteReportRow report={item} first={first} last={last} onMove={onMove} onRemove={() => remove(item)} />}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** @deprecated The section lists favourite reports too: use SidebarFavorites. */
export const SidebarFavoriteApps = SidebarFavorites

function FavoriteRow({ app, first, last, onToggle, onMove, onRemove }: {
  app: FavoriteApp; first: boolean; last: boolean
  onToggle: () => void; onMove: (delta: -1 | 1) => void; onRemove: () => void
}) {
  const pathname = usePathname()
  const navId = useId()
  const inApp = pathname === `/apps/${app.slug}` || pathname.startsWith(`/apps/${app.slug}/`)
  return (
    <>
      <div className={cn("group/fav relative flex min-h-8 items-center gap-0.5 rounded-md pr-1 hover:bg-[var(--sidebar-hover-bg)]")}>
        {inApp && <span aria-hidden className="absolute -left-2 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-[color:var(--theme-sidebar-accent,var(--theme-primary))]" />}
        <button type="button" onClick={onToggle} aria-expanded={app.expanded} aria-controls={navId}
          aria-label={app.expanded ? `Hide ${app.name} pages` : `Show ${app.name} pages`}
          className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-sm hover:bg-[var(--sidebar-hover-bg)]", sidebarMuted)}
          data-favorite-app-toggle={app.slug}>
          <ChevronRight className={cn("size-3.5 transition-transform duration-[var(--ds-dur-fast)]", app.expanded && "rotate-90")} aria-hidden />
        </button>
        <Link href={appHref(app)} className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-ui font-medium", inApp ? accent : "text-[color:var(--theme-sidebar-text)]")}
          aria-current={inApp ? "true" : undefined}>
          <AppIconTile icon={app.icon} color={app.color} size="sm" className="size-5 shrink-0 rounded [&>svg]:size-3" />
          <span className="min-w-0 break-words leading-snug">{app.name}</span>
        </Link>
        <GripVertical className={cn("size-3.5 shrink-0 cursor-grab opacity-0 group-hover/fav:opacity-60 pointer-coarse:hidden", sidebarMuted)} aria-hidden />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={`${app.name} favourite options`}
              className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-[var(--sidebar-hover-bg)] focus-visible:opacity-100 group-hover/fav:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100", sidebarMuted)}
              data-favorite-app-menu={app.slug}>
              <MoreHorizontal className="size-3.5" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="right" className="min-w-[200px]">
            <DropdownMenuItem icon={<ArrowUp />} disabled={first} onSelect={() => onMove(-1)}>Move up</DropdownMenuItem>
            <DropdownMenuItem icon={<ArrowDown />} disabled={last} onSelect={() => onMove(1)}>Move down</DropdownMenuItem>
            <DropdownMenuItem icon={<StarOff />} onSelect={onRemove} data-favorite-app-remove={app.slug}>Remove from favourites</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {app.expanded && (
        <div id={navId} className="pb-1 pl-7">
          <FavoriteAppNav app={app} tone="sidebar" />
        </div>
      )}
    </>
  )
}

/** One app's navigation: read when shown, every entry a link straight to its page. */
export function FavoriteAppNav({ app, tone, onNavigate }: { app: FavoriteApp; tone: "sidebar" | "popover"; onNavigate?: () => void }) {
  const pathname = usePathname()
  const { entries, loading, error } = useAppNav(app.id, true)
  const muted = tone === "sidebar" ? sidebarMuted : "text-fg-muted"
  if (loading) return <p className={cn("px-2 py-1 text-xs", muted)} role="status">Loading pages…</p>
  if (error) return <p className={cn("px-2 py-1 text-xs", muted)}>Couldn&apos;t load this app&apos;s pages.</p>
  if (!entries.length) return <p className={cn("px-2 py-1 text-xs", muted)}>No pages to show.</p>
  return (
    <ul className="space-y-0.5" aria-label={`${app.name} pages`} data-favorite-app-nav={app.slug}>
      {groupEntries(entries).map((block, i) => (
        <li key={`${block.group ?? ""}-${i}`}>
          {block.group && <p className={cn("truncate px-2 pb-0.5 pt-1.5 text-2xs font-medium uppercase tracking-wide", muted)}>{block.group}</p>}
          <ul className="space-y-0.5">
            {block.items.map((entry) => <li key={entry.key}><NavEntryLink entry={entry} tone={tone} active={entryIsActive(entry.href, pathname)} onNavigate={onNavigate} /></li>)}
          </ul>
        </li>
      ))}
    </ul>
  )
}

function NavEntryLink({ entry, tone, active, onNavigate }: { entry: NavSearchEntry; tone: "sidebar" | "popover"; active: boolean; onNavigate?: () => void }) {
  const external = isExternalHref(entry.href)
  const className = cn(
    "flex min-h-7 min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium",
    tone === "sidebar"
      ? cn("hover:bg-[var(--sidebar-hover-bg)]", active ? cn("bg-[var(--theme-sidebar-active)]", accent) : sidebarMuted, "hover:text-[color:var(--theme-sidebar-text)]")
      : cn("hover:bg-subtle", active ? "bg-subtle text-fg" : "text-fg-muted hover:text-fg"),
  )
  if (external) {
    return (
      <a href={entry.href} target="_blank" rel="noopener noreferrer" className={className} onClick={onNavigate} data-favorite-app-entry={entry.kind}>
        <span className="min-w-0 break-words leading-snug">{entry.label}</span>
        <ExternalLink className="size-3 shrink-0 opacity-70" aria-label="(opens in a new tab)" />
      </a>
    )
  }
  return (
    <Link href={entry.href} className={className} aria-current={active ? "page" : undefined} onClick={onNavigate} data-favorite-app-entry={entry.kind}>
      <span className="min-w-0 break-words leading-snug">{entry.label}</span>
    </Link>
  )
}

/** The icon rail: the app's tile, opening a popover with its navigation. */
function RailFavorite({ app, onRemove }: { app: FavoriteApp; onRemove: () => void }) {
  const pathname = usePathname()
  const [openOn, setOpenOn] = useState<string | null>(null)
  const open = openOn === pathname
  const inApp = pathname === `/apps/${app.slug}` || pathname.startsWith(`/apps/${app.slug}/`)
  return (
    <Popover open={open} onOpenChange={(next) => setOpenOn(next ? pathname : null)} width={260} aria-label={`${app.name} pages`}
      trigger={(t) => (
        <Tooltip content={app.name} side="right">
          <button type="button" {...t} className={cn(sidebarItemClass, "relative justify-center px-0")} aria-label={app.name} data-favorite-app-rail={app.slug}>
            {inApp && <span aria-hidden className="absolute -left-2 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-[color:var(--theme-sidebar-accent,var(--theme-primary))]" />}
            <AppIconTile icon={app.icon} color={app.color} size="sm" className="size-5 rounded [&>svg]:size-3" />
          </button>
        </Tooltip>
      )}>
      {(close) => (
        <div className="flex flex-col gap-2">
          <Link href={appHref(app)} onClick={close} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-ui font-medium text-fg hover:bg-subtle">
            <AppIconTile icon={app.icon} color={app.color} size="sm" />
            <span className="truncate">{app.name}</span>
          </Link>
          <FavoriteAppNav app={app} tone="popover" onNavigate={close} />
          <div className="border-t border-border pt-2">
            <button type="button" onClick={() => { onRemove(); close() }} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fg-muted hover:bg-subtle hover:text-fg">
              <StarOff className="size-3.5" aria-hidden /> Remove from favourites
            </button>
          </div>
        </div>
      )}
    </Popover>
  )
}
