"use client"

import { useEffect, useState } from "react"
import { PHONE_MEDIA_QUERY } from "@/lib/mobile/breakpoint"

/**
 * Phone: below Tailwind's `md` (768px), or a short touch screen (a phone in
 * landscape) — lib/mobile/breakpoint.ts. The CSS `md` / `max-md` variants
 * follow the same rule (app/globals.css), so the dashboard shell (sidebar /
 * drawer / bottom tab bar) and these hooks always agree.
 */
/**
 * SSR-safe mobile detection. Returns `false` on the server and during the
 * first client render (so hydration matches), then reflects the live
 * phone media query and updates on resize/rotation.
 */
export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(false)

  useEffect(() => {
    const mql = window.matchMedia(PHONE_MEDIA_QUERY)
    const onChange = () => setIsMobile(mql.matches)
    onChange()
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return isMobile
}

/**
 * Like useIsMobile, but right from the first render: reads the media query
 * synchronously. Only for components that never render on the server — the
 * dashboard shell mounts its pages after hydration (components/layout/
 * dashboard-shell.tsx), so a page there can pick its phone or desktop layout
 * without first rendering (and fetching for) the other one.
 */
export function useIsMobileNow(): boolean {
  const query = PHONE_MEDIA_QUERY
  const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches)

  useEffect(() => {
    const mql = window.matchMedia(query)
    const onChange = () => setIsMobile(mql.matches)
    onChange()
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [query])

  return isMobile
}
