"use client"

import {
  AppWindow, Briefcase, Building2, Calendar, ChartColumn, ChartPie, ClipboardList, FileText, Folder, Gauge, GraduationCap, Headphones,
  HeartPulse, House, Inbox, Landmark, LayoutDashboard, LayoutGrid, ListChecks, Package, Receipt, Rocket, Scale, Shield, ShoppingCart,
  Star, Truck, Users, Wrench, History, Heading, Image, Link, MousePointerClick, Table, Timer, Type,
  Activity, AlarmClock, ArrowRightLeft, Bell, Bot, BriefcaseBusiness, CalendarDays, ChartSpline, ChevronsUpDown, CircleHelp, Columns3, Contact, Cog,
  FileBarChart, FileInput, Filter, GitCommitVertical, Globe, Grid2x2, Grid3x3, Hand, Hourglass, IdCard, KeyRound, LayoutPanelTop, ListFilter, Lock, Mail,
  MapPin, Megaphone, MessageSquare, Minus, Network, OctagonAlert, PanelLeft, PanelTop, PanelsTopLeft, Play, Rss, Search, Settings, Sheet, Space,
  Tag, Target, TableProperties, TrendingUp, UserRound, UsersRound, Video, Zap,
  BookOpen, Calculator, CalendarClock, CircleCheck, ClipboardCheck, DollarSign, Download, FilePen, FilePlus, Files, Flag, HardHat, LifeBuoy,
  ListTodo, Plus, SquareKanban, UserPlus, TextCursorInput, Puzzle, ChartColumnStacked, Trophy,
  type LucideIcon, type LucideProps,
} from "lucide-react"
import { DynamicIcon, type IconName } from "lucide-react/dynamic"
import { createElement, forwardRef, type CSSProperties } from "react"
import { useQuery } from "@tanstack/react-query"
import { serverQuery } from "@/lib/server-read"
import { customIconId } from "@/lib/apps/icon-svg"
import { lucideIconKey } from "@/lib/apps/icon-names"
import { MATERIAL_ICONS_URL, materialName } from "@/lib/icons/material"
import { resolveStorageUrl } from "@/lib/storage/refs"
import { cn } from "@/lib/utils"
import { appBrand, brandCssVars } from "@/lib/apps/brand"
import { appColorRoles } from "@/lib/apps/color-roles"

/**
 * App and page icons (lucide, by name — apps.icon / app_pages.icon) and the
 * app's colour tile. Colours: the app's accent when it has one, otherwise
 * the workspace primary; text on the tile uses the theme's on-primary colour
 * when no accent is set.
 */

export const APP_ICONS: Record<string, LucideIcon> = {
  LayoutGrid, AppWindow, LayoutDashboard, Briefcase, Building2, Calendar, ChartColumn, ChartPie, ClipboardList, FileText, Folder, Gauge,
  GraduationCap, Headphones, HeartPulse, House, Inbox, Landmark, ListChecks, Package, Receipt, Rocket, Scale, Shield, ShoppingCart,
  Star, Truck, Users, Wrench, Bell, Bot, CalendarDays, CircleHelp, Cog, Contact, Globe, Hand, KeyRound, Lock, Mail, MapPin, Megaphone,
  MessageSquare, Play, Search, Settings, Tag, Target, TrendingUp, UserRound, Video, Zap,
  // Common button / KPI icons (the app spec guide and the gallery apps use them).
  Plus, Download, ClipboardCheck, CircleCheck, ListTodo, SquareKanban, BookOpen, LifeBuoy, DollarSign, Calculator, CalendarClock, Files,
  FilePlus, FilePen, Flag, HardHat, UserPlus,
}

/** Widget catalogue icons (lib/apps/widgets.ts WIDGET_CATALOG.icon). */
export const WIDGET_ICONS: Record<string, LucideIcon> = {
  MousePointerClick, ListChecks, Timer, Gauge, ChartColumn, Table, History, Heading, Text: Type, Type, Image, Link,
  Activity, AlarmClock, AppWindow, ArrowRightLeft, Bot, BriefcaseBusiness, CalendarDays, ChartPie, ChartSpline, ChevronsUpDown, Columns3, Contact,
  FileBarChart, FileInput, Filter, GitCommitVertical, Grid2x2, Grid3x3, Hourglass, IdCard, Inbox, LayoutGrid, LayoutPanelTop, ListFilter,
  Megaphone, Minus, Network, OctagonAlert, PanelLeft, PanelTop, PanelsTopLeft, Play, Rss, Search, Sheet, Space, TableProperties, Target,
  TrendingUp, Users, UsersRound, Video, TextCursorInput, Puzzle, ChartColumnStacked, Trophy,
}

export const APP_ICON_NAMES = Object.keys(APP_ICONS)

export interface CustomIconInfo { id: string; token: string; name: string; url: string; tint: boolean; format?: "svg" | "png" | "webp"; fill?: boolean }

/** The workspace's uploaded icons (one cached read). */
export function useCustomIcons(enabled = true) {
  return useQuery({ queryKey: ["apps", "icons"], enabled, queryFn: async () => ((await serverQuery("apps.icons", {})) ?? []) as CustomIconInfo[], staleTime: 300_000 })
}

/**
 * An uploaded icon (SVG, PNG or WebP), never inlined: an <img> (its own
 * colours), or — "Use theme colour", SVG only — a CSS mask filled with
 * currentColor, so a single-colour icon follows the text / app colour in
 * light and dark.
 */
export function CustomIcon({ id, className, style, ...rest }: { id: string } & LucideProps) {
  const icons = useCustomIcons()
  const icon = icons.data?.find((i) => i.id === id)
  const label = (rest as { "aria-label"?: string })["aria-label"]
  const hidden = (rest as { "aria-hidden"?: boolean | "true" })["aria-hidden"]
  if (!icon) return <span className={cn("inline-block rounded-sm bg-current/20", className)} style={style as CSSProperties} aria-hidden />
  const url = resolveStorageUrl(icon.url)
  if (icon.tint) {
    return <span role={label ? "img" : undefined} aria-label={label} aria-hidden={hidden} className={cn("inline-block shrink-0", className)} style={{ ...(style as CSSProperties), backgroundColor: "currentColor", WebkitMaskImage: `url("${url}")`, maskImage: `url("${url}")`, WebkitMaskSize: "contain", maskSize: "contain", WebkitMaskRepeat: "no-repeat", maskRepeat: "no-repeat", WebkitMaskPosition: "center", maskPosition: "center" }} data-custom-icon={id} />
  }
  // eslint-disable-next-line @next/next/no-img-element -- sanitised SVG / checked raster from the workspace icon library, drawn as an image (never inlined)
  return <img src={url} alt={label ?? ""} aria-hidden={hidden} className={cn("shrink-0 object-contain", className)} style={style as CSSProperties} data-custom-icon={id} />
}

const customComponents = new Map<string, LucideIcon>()
function customComponent(id: string): LucideIcon {
  let c = customComponents.get(id)
  if (!c) {
    c = forwardRef<SVGSVGElement, LucideProps>(function Custom(props, _ref) { void _ref; return <CustomIcon id={id} {...props} /> }) as unknown as LucideIcon
    customComponents.set(id, c)
  }
  return c
}

/**
 * Any other lucide icon (lib/apps/icon-names.ts lucideIcons), loaded on
 * demand by lucide-react/dynamic so the built-in set stays the only icons
 * in the app bundle. Until it arrives an empty box of the same size holds
 * its place (no layout shift).
 */
const lucideComponents = new Map<string, LucideIcon>()
function lucideComponent(key: string): LucideIcon {
  let c = lucideComponents.get(key)
  if (!c) {
    c = forwardRef<SVGSVGElement, LucideProps>(function LucideByName({ className, style, ...props }, ref) {
      const hidden = (props as { "aria-hidden"?: boolean | "true" })["aria-hidden"]
      const placeholder = () => <span className={cn("inline-block shrink-0", className)} style={style as CSSProperties} aria-hidden={hidden ?? true} data-icon-loading />
      return <DynamicIcon {...props} ref={ref} name={key as IconName} className={className} style={style} fallback={placeholder} data-lucide-icon={key} />
    }) as unknown as LucideIcon
    lucideComponents.set(key, c)
  }
  return c
}

/**
 * A Material Symbols icon (lib/icons/material.ts): its path from the app's own
 * icon file (fetched once, then cached), drawn in currentColor at the size
 * the className gives; an empty box of that size holds its place meanwhile.
 */
export function useMaterialIcons(enabled = true) {
  return useQuery({
    queryKey: ["icons", "material"], enabled, staleTime: Infinity, gcTime: Infinity,
    queryFn: async () => { const r = await fetch(MATERIAL_ICONS_URL); if (!r.ok) throw new Error("Icons unavailable"); const j = (await r.json()) as { icons: Record<string, string>; icons24?: Record<string, string> }; return { icons: j.icons, icons24: j.icons24 ?? {} } },
  })
}
export function MaterialIcon({ name, className, style, ...rest }: { name: string } & LucideProps) {
  const icons = useMaterialIcons()
  // Material Symbols (viewBox 0 -960 960 960), else a classic Material Icons name Symbols lacks (24 × 24).
  const sym = icons.data?.icons[name]
  const classic = sym ? undefined : icons.data?.icons24[name]
  const d = sym ?? classic
  const label = (rest as { "aria-label"?: string })["aria-label"]
  if (!d) return <span className={cn("inline-block size-4 shrink-0", className)} style={style as CSSProperties} aria-hidden data-icon-loading data-material-icon={name} />
  return (
    <svg viewBox={sym ? "0 -960 960 960" : "0 0 24 24"} fill="currentColor" className={cn("size-4 shrink-0", className)} style={style as CSSProperties} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} data-material-icon={name}>
      <path d={d} />
    </svg>
  )
}
const materialComponents = new Map<string, LucideIcon>()
function materialComponent(name: string): LucideIcon {
  let c = materialComponents.get(name)
  if (!c) {
    c = forwardRef<SVGSVGElement, LucideProps>(function Material(props, _ref) { void _ref; return <MaterialIcon name={name} {...props} /> }) as unknown as LucideIcon
    materialComponents.set(name, c)
  }
  return c
}

/** An icon by name: built-in / any lucide (PascalCase), an uploaded icon (svg:<id>), or Material ("material:school"; a bare name with set "material"). */
export function appIcon(name: string | null | undefined, set?: "lucide" | "material" | null): LucideIcon {
  const material = materialName(name, set)
  if (material) return materialComponent(material)
  const custom = customIconId(name)
  if (custom) return customComponent(custom)
  const builtin = name ? APP_ICONS[name] ?? WIDGET_ICONS[name] : undefined
  if (builtin) return builtin
  const key = lucideIconKey(name)
  return key ? lucideComponent(key) : LayoutGrid
}

/** Black or white text for a #rrggbb background (WCAG relative luminance). */
export function readableOn(hex: string): "#000000" | "#ffffff" {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!m) return "#ffffff"
  const lin = (c: string) => {
    const v = parseInt(c, 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const l = 0.2126 * lin(m[1]) + 0.7152 * lin(m[2]) + 0.0722 * lin(m[3])
  return l > 0.179 ? "#000000" : "#ffffff"
}

/** An icon by name (built-in or uploaded), drawn without creating a component during render. */
export function AppIconGlyph({ name, className, set }: { name: string | null | undefined; className?: string; set?: "lucide" | "material" | null }) {
  return createElement(appIcon(name, set), { className, "aria-hidden": true })
}

export function AppIconTile({ icon, color, size = "md", className }: { icon: string | null | undefined; color: string | null | undefined; size?: "sm" | "md" | "lg"; className?: string }) {
  const custom = customIconId(icon)
  // An uploaded logo that fills the tile (PNG / WebP by default): drawn edge to edge; the library is read only for uploaded icons.
  if (custom) return <CustomIconTile id={custom} icon={icon} color={color} size={size} className={className} />
  return <IconTileFrame icon={icon} color={color} size={size} className={className} />
}

const TILE_SIZE = { sm: "size-6", md: "size-8", lg: "size-10" } as const

function IconTileFrame({ icon, color, size = "md", className }: { icon: string | null | undefined; color: string | null | undefined; size?: "sm" | "md" | "lg"; className?: string }) {
  const style: CSSProperties | undefined = color ? { background: color, color: readableOn(color) } : undefined
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md",
        !color && "bg-primary text-primary-fg",
        TILE_SIZE[size],
        className,
      )}
      style={style}
    >
      {createElement(appIcon(icon), { className: size === "sm" ? "size-3.5" : size === "lg" ? "size-5" : "size-4" })}
    </span>
  )
}

function CustomIconTile({ id, icon, color, size = "md", className }: { id: string; icon: string | null | undefined; color: string | null | undefined; size?: "sm" | "md" | "lg"; className?: string }) {
  const icons = useCustomIcons()
  const entry = icons.data?.find((i) => i.id === id)
  if (!entry?.fill) return <IconTileFrame icon={icon} color={color} size={size} className={className} />
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md", TILE_SIZE[size], className, "bg-transparent")} data-app-icon-fill>
      {/* eslint-disable-next-line @next/next/no-img-element -- checked upload from the workspace icon library, drawn as an image */}
      <img src={resolveStorageUrl(entry.url)} alt="" className="size-full object-cover" data-custom-icon={id} />
    </span>
  )
}

/**
 * CSS variables that layer an app's accent colour on the workspace theme
 * (inside the app only): the accent tokens (accent, accent-text,
 * accent-wash) take the app colour; primary stays the workspace's.
 */
export function appAccentStyle(color: string | null | undefined): CSSProperties | undefined {
  if (!color) return undefined
  return {
    "--theme-accent": color,
    "--app-accent": color,
    "--app-accent-fg": readableOn(color),
    "--app-accent-wash": `color-mix(in oklab, ${color} 14%, transparent)`,
  } as CSSProperties
}

/**
 * The app's brand on its root (lib/apps/brand.ts): accent and secondary
 * (raw, plus light / dark variants that keep 3:1 on cards and 4.5:1 for
 * text), the chart palette led by the brand colours, corner radius, card
 * padding and grid gap. components/apps/apps.css picks the mode's values.
 */
export function appBrandStyle(app: Parameters<typeof appBrand>[0]): CSSProperties {
  // Colour roles (lib/apps/color-roles.ts) on top: none set → exactly the brand variables.
  return { ...brandCssVars(appBrand(app)), ...appColorRoles(app as Parameters<typeof appColorRoles>[0]).vars } as CSSProperties
}

/** The data attributes the brand CSS keys on (data-app-brand only when the app has its own colour). */
export function appBrandAttrs(app: Parameters<typeof appBrand>[0]): Record<string, string | undefined> {
  const b = appBrand(app)
  const roles = appColorRoles(app as Parameters<typeof appColorRoles>[0]).roles
  return { "data-app-brand": b.accent ? "" : undefined, "data-app-density": b.density, "data-app-radius": b.radius, "data-app-header-style": b.header, "data-app-colors": roles.length ? roles.join(" ") : undefined }
}
