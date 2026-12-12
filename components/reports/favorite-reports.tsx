"use client"

import { useState } from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import {
  ArrowDown, ArrowUp, ChartArea, ChartBar, ChartColumn, ChartColumnStacked, ChartLine, ChartPie, ChartScatter, FileBarChart, Funnel,
  GripVertical, MoreHorizontal, Radar, SquareArrowOutUpRight, Star, StarOff, Table2, type LucideIcon,
} from "lucide-react"
import { Popover } from "@/components/ui/popover"
import { Tooltip } from "@/components/ui/tooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { sidebarItemClass, sidebarMuted } from "@/components/layout/sidebar-nav-item"
import { onReportPage, reportHref, type FavoriteReport, type FavoriteReportSummary } from "@/lib/favorites/menu"
import { toastError } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { useFavoriteReportActions, useFavoriteReports } from "@/components/apps/use-apps"

/**
 * Favourite reports: the star toggle (Reports list rows / cards, the report
 * page header) and the report rows of the side menu's Favourites (listed
 * with favourite apps in one order: components/apps/favorite-apps.tsx).
 * Reports have no views, tabs or sections of their own, so a report row is a
 * flat link (no chevron). Reports the person can no longer see are not
 * listed (the server filters them; their names are never sent).
 */

const accent = "text-[color:var(--theme-sidebar-accent,var(--theme-primary))]"

const VISUALIZATION_ICONS: Record<string, LucideIcon> = {
  table: Table2,
  bar: ChartColumn,
  "stacked-bar": ChartColumnStacked,
  "horizontal-bar": ChartBar,
  line: ChartLine,
  area: ChartArea,
  pie: ChartPie,
  radar: Radar,
  scatter: ChartScatter,
  funnel: Funnel,
}

/** The icon for a report: its chart type, else the reports icon. */
export function reportIcon(visualization: string | null | undefined): LucideIcon {
  return (visualization && VISUALIZATION_ICONS[visualization]) || FileBarChart
}

/** A report's tile in the side menu (same size as an app's tile). */
export function ReportIconTile({ visualization, className }: { visualization: string | null | undefined; className?: string }) {
  const Icon = reportIcon(visualization)
  return (
    <span aria-hidden className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded bg-[var(--sidebar-hover-bg)]", className)} data-report-icon={visualization ?? "report"}>
      <Icon className="size-3" />
    </span>
  )
}

/** The star: filled when the report is a favourite. Hidden without reports access or before the migration. */
export function FavoriteReportStar({ report, className, size = 14, withLabel = false }: {
  report: FavoriteReportSummary
  className?: string
  size?: number
  /** Show "Favourite" / "Add to favourites" beside the icon. */
  withLabel?: boolean
}) {
  const { favorites, enabled, migrationPending, loading } = useFavoriteReports()
  const { toggle } = useFavoriteReportActions()
  if (!enabled || migrationPending || loading) return null
  const on = favorites.some((f) => f.id === report.id)
  const label = on ? `Remove ${report.name} from favourites` : `Add ${report.name} to favourites`
  const onClick = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const error = await toggle(report, !on)
    if (error) toastError("Favourite reports", error)
  }
  const button = (
    <button type="button" onClick={onClick} aria-pressed={on} aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm p-1 transition-colors duration-[var(--ds-dur-fast)] hover:bg-muted",
        on ? "text-warning" : "text-fg-muted hover:text-fg",
        withLabel && "px-2 text-xs font-medium",
        className,
      )}
      data-favorite-report-star={report.id} data-favorite={on ? "true" : "false"}>
      <Star style={{ width: size, height: size }} fill={on ? "currentColor" : "none"} aria-hidden />
      {withLabel && <span>{on ? "Favourite" : "Add to favourites"}</span>}
    </button>
  )
  return withLabel ? button : <Tooltip content={on ? "Favourite — click to remove" : "Add to favourites"}>{button}</Tooltip>
}

/** "Add to favourites" / "Remove from favourites" for a report's ⋮ menu (nothing without reports access or before the migration). */
export function FavoriteReportMenuItem({ report }: { report: FavoriteReportSummary }) {
  const { favorites, enabled, migrationPending, loading } = useFavoriteReports()
  const { toggle } = useFavoriteReportActions()
  if (!enabled || migrationPending || loading) return null
  const on = favorites.some((f) => f.id === report.id)
  return (
    <DropdownMenuItem icon={on ? <StarOff /> : <Star />} data-favorite-report-menu-item={report.id}
      onSelect={async () => { const error = await toggle(report, !on); if (error) toastError("Favourite reports", error) }}>
      {on ? "Remove from favourites" : "Add to favourites"}
    </DropdownMenuItem>
  )
}

/** A favourite report in the side menu: icon and name (wrapping), a flat link; ⋮ Open, Open in new tab, Move up / down, Remove. */
export function FavoriteReportRow({ report, first, last, onMove, onRemove }: {
  report: FavoriteReport; first: boolean; last: boolean
  onMove: (delta: -1 | 1) => void; onRemove: () => void
}) {
  const pathname = usePathname()
  const router = useRouter()
  const active = onReportPage(report.id, pathname)
  const href = reportHref(report.id)
  return (
    <div className="group/fav relative flex min-h-8 items-center gap-0.5 rounded-md pr-1 hover:bg-[var(--sidebar-hover-bg)]">
      {active && <span aria-hidden className="absolute -left-2 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-[color:var(--theme-sidebar-accent,var(--theme-primary))]" />}
      {/* No chevron (a report has no sub-entries); the spacer keeps report and app names aligned. */}
      <span aria-hidden className="inline-flex size-6 shrink-0" />
      <Link href={href} className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-ui font-medium", active ? accent : "text-[color:var(--theme-sidebar-text)]")}
        aria-current={active ? "page" : undefined}>
        <ReportIconTile visualization={report.visualization} />
        <span className="min-w-0 break-words leading-snug">{report.name}</span>
      </Link>
      <GripVertical className={cn("size-3.5 shrink-0 cursor-grab opacity-0 group-hover/fav:opacity-60 pointer-coarse:hidden", sidebarMuted)} aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" aria-label={`${report.name} favourite options`}
            className={cn("inline-flex size-6 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-[var(--sidebar-hover-bg)] focus-visible:opacity-100 group-hover/fav:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100", sidebarMuted)}
            data-favorite-report-menu={report.id}>
            <MoreHorizontal className="size-3.5" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="right" className="min-w-[200px]">
          <DropdownMenuItem icon={<FileBarChart />} onSelect={() => router.push(href)} data-favorite-report-open={report.id}>Open</DropdownMenuItem>
          <DropdownMenuItem icon={<SquareArrowOutUpRight />} onSelect={() => { window.open(href, "_blank", "noopener,noreferrer") }} data-favorite-report-open-tab={report.id}>Open in new tab</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon={<ArrowUp />} disabled={first} onSelect={() => onMove(-1)}>Move up</DropdownMenuItem>
          <DropdownMenuItem icon={<ArrowDown />} disabled={last} onSelect={() => onMove(1)}>Move down</DropdownMenuItem>
          <DropdownMenuItem icon={<StarOff />} onSelect={onRemove} data-favorite-report-remove={report.id}>Remove from favourites</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** The icon rail: the report's tile, opening a popover with Open, Open in new tab and Remove. */
export function RailFavoriteReport({ report, onRemove }: { report: FavoriteReport; onRemove: () => void }) {
  const pathname = usePathname()
  const [openOn, setOpenOn] = useState<string | null>(null)
  const open = openOn === pathname
  const active = onReportPage(report.id, pathname)
  const href = reportHref(report.id)
  return (
    <Popover open={open} onOpenChange={(next) => setOpenOn(next ? pathname : null)} width={260} aria-label={report.name}
      trigger={(t) => (
        <Tooltip content={report.name} side="right">
          <button type="button" {...t} className={cn(sidebarItemClass, "relative justify-center px-0")} aria-label={report.name} data-favorite-report-rail={report.id}>
            {active && <span aria-hidden className="absolute -left-2 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-[color:var(--theme-sidebar-accent,var(--theme-primary))]" />}
            <ReportIconTile visualization={report.visualization} />
          </button>
        </Tooltip>
      )}>
      {(close) => (
        <div className="flex flex-col gap-2">
          <Link href={href} onClick={close} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-ui font-medium text-fg hover:bg-subtle" aria-current={active ? "page" : undefined}>
            <ReportIconTile visualization={report.visualization} className="bg-subtle" />
            <span className="min-w-0 break-words leading-snug">{report.name}</span>
          </Link>
          <a href={href} target="_blank" rel="noopener noreferrer" onClick={close} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-fg-muted hover:bg-subtle hover:text-fg">
            <SquareArrowOutUpRight className="size-3.5" aria-hidden /> Open in new tab
          </a>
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
