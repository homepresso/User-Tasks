"use client"

import { useEffect } from "react"
import { useWorkspaceTheme } from "@/components/providers/theme-provider"

/**
 * Keeps the browser's theme colour (the phone's status bar and toolbar tint,
 * an installed app's title bar) on the top bar's colour of the workspace
 * theme, in the palette in use (light / dark). The static default in
 * app/layout.tsx is the default theme's.
 */
export function ThemeColorSync() {
  const { palette } = useWorkspaceTheme()
  const color = (palette as { topbar?: string }).topbar ?? null
  useEffect(() => {
    if (!color) return
    const meta = document.createElement("meta")
    meta.name = "theme-color"
    meta.content = color
    meta.setAttribute("data-ut-theme-color", "")
    // Last in <head> wins over the media-query defaults from the viewport export.
    document.head.appendChild(meta)
    return () => meta.remove()
  }, [color])
  return null
}
