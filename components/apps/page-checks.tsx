"use client"

import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { serverQuery } from "@/lib/server-read"
import type { AppReadabilityCheck } from "@/lib/apps/readability"
import { CircleCheck, Info, Sparkles, TriangleAlert, Wand2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover } from "@/components/ui/popover"
import { applyAllFixes, applyCheckFix, menuChecks, pageChecks, type CheckApp, type DesignCheck } from "@/lib/apps/lint"
import type { AppWidget } from "@/lib/apps/schema"

/**
 * The builder's Checks button and panel (lib/apps/lint.ts): what would make
 * this page look unfinished to the people using it — placeholder labels,
 * duplicate or redundant navigation, a page header that isn't at the top,
 * untitled data widgets, oversized lists, mismatched icons — each with its
 * one-click fix where the fix is safe, and "Fix all". App-menu items are
 * fixed in App settings.
 */
export function usePageChecks(app: CheckApp, widgets: readonly AppWidget[]): DesignCheck[] {
  return useMemo(() => [...pageChecks(app, { title: "", widgets }), ...menuChecks(app)], [app, widgets])
}

/**
 * App-wide readability tips (lib/apps/readability.ts — unnamed rules, page
 * titles and icons, hidden pages nothing opens, workflow inputs that don't
 * match, hidden filters nothing sets), for the saved draft with this page as
 * edited. Debounced by the query key; the same tips come back from the
 * apps_* write tools.
 */
export function useAppReadability(app: string, page: { id: string; title: string; icon: string | null; layout: unknown; filters: unknown }) {
  const now = JSON.stringify(page)
  const [key, setKey] = useState(now)
  useEffect(() => {
    const t = setTimeout(() => setKey(now), 800)
    return () => clearTimeout(t)
  }, [now])
  return useQuery({
    queryKey: ["apps", "readability", app, key],
    queryFn: async () => {
      const p = JSON.parse(key) as typeof page
      return ((await serverQuery("apps.readability", { app, page_id: p.id, title: p.title, icon: p.icon, layout: p.layout, filters: p.filters })) as { checks: AppReadabilityCheck[] }).checks
    },
    placeholderData: (prev) => prev,
    staleTime: 15_000,
    retry: false,
  })
}

export function PageChecksButton({ app, widgets, checks, appChecks = [], currentPage, onChange, onSelect, onOpenSettings, onOpenPage }: {
  app: CheckApp
  widgets: readonly AppWidget[]
  checks: DesignCheck[]
  /** App-wide readability tips (useAppReadability). */
  appChecks?: AppReadabilityCheck[]
  /** This page's slug (its tips show "Show widget"; others "Open page"). */
  currentPage?: string
  onChange: (widgets: AppWidget[]) => void
  onSelect: (widgetId: string) => void
  onOpenSettings: () => void
  onOpenPage?: (slug: string) => void
}) {
  const total = checks.length + appChecks.length
  const warnings = checks.filter((c) => c.severity === "warning").length + appChecks.filter((c) => c.severity === "warning").length
  const fixable = checks.filter((c) => c.fix && c.widget && c.fix.kind !== "auto_height").length
  return (
    <Popover width={420} aria-label="Design checks"
      trigger={(t) => (
        <Button {...t} size="sm" variant={warnings ? "secondary" : "ghost"} data-page-checks={total}
          leadingIcon={warnings ? <TriangleAlert className="text-warning" /> : total ? <Info className="text-info" /> : <CircleCheck className="text-success" />}>
          {total ? `Checks (${total})` : "Checks OK"}
        </Button>
      )}>
      {(close) => (
        <div className="space-y-2" data-page-checks-panel>
          <div className="flex items-center justify-between gap-2">
            <p className="text-ui font-semibold text-fg">Design checks</p>
            {fixable > 1 && (
              <Button size="sm" variant="secondary" leadingIcon={<Sparkles />} onClick={() => onChange(applyAllFixes(widgets, app))} data-page-checks-fix-all>Fix all ({fixable})</Button>
            )}
          </div>
          {!checks.length ? (
            <p className="flex items-center gap-2 text-ui text-fg-muted"><CircleCheck className="size-4 text-success" aria-hidden />Nothing to tidy up on this page.</p>
          ) : (
            <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
              {checks.map((c) => (
                <li key={c.key} className="rounded-md border border-border-subtle p-2.5" data-page-check={c.code}>
                  <div className="flex items-start gap-2">
                    {c.severity === "warning" ? <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-label="Warning" /> : <Info className="mt-0.5 size-4 shrink-0 text-info" aria-label="Note" />}
                    <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg">{c.message}</p>
                  </div>
                  {(c.widget || c.key.endsWith(":menu")) && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-6">
                      {c.fix && c.widget && (
                        <Button size="sm" variant="secondary" leadingIcon={<Wand2 />} onClick={() => onChange(applyCheckFix(widgets, c, app))} data-page-check-fix={c.fix.kind}>{c.fix.label}</Button>
                      )}
                      {c.widget && <Button size="sm" variant="ghost" onClick={() => { onSelect(c.widget!); close() }}>Show widget</Button>}
                      {c.key.endsWith(":menu") && <Button size="sm" variant="ghost" onClick={() => { onOpenSettings(); close() }}>Open App settings</Button>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {appChecks.length > 0 && (
            <div className="space-y-1.5 border-t border-border-subtle pt-2" data-app-readability>
              <p className="text-xs font-semibold text-fg">Across the app ({appChecks.length})</p>
              <ul className="max-h-[40vh] space-y-1.5 overflow-y-auto pr-1">
                {appChecks.map((c, i) => (
                  <li key={`${c.code}:${c.page ?? ""}:${c.rule ?? c.widget ?? i}`} className="rounded-md border border-border-subtle p-2.5" data-app-readability-check={c.code}>
                    <div className="flex items-start gap-2">
                      {c.severity === "warning" ? <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-label="Warning" /> : <Info className="mt-0.5 size-4 shrink-0 text-info" aria-label="Note" />}
                      <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg">{c.message}</p>
                    </div>
                    {(c.page || (!c.page && c.rule)) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-6">
                        {c.page && c.page === currentPage && c.widget && <Button size="sm" variant="ghost" onClick={() => { onSelect(c.widget!); close() }}>Show widget</Button>}
                        {c.page && c.page !== currentPage && onOpenPage && <Button size="sm" variant="ghost" onClick={() => { onOpenPage(c.page!); close() }}>Open page</Button>}
                        {!c.page && c.rule && <Button size="sm" variant="ghost" onClick={() => { onOpenSettings(); close() }}>Open App settings</Button>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-2xs text-fg-muted">Fixes change this page only; Save to keep them. Publishing lists the same warnings.</p>
        </div>
      )}
    </Popover>
  )
}
