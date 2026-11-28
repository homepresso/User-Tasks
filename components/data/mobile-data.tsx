"use client"

import Link from "next/link"
import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, Database, Plus, Table2 } from "lucide-react"
import { SearchInput } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState } from "@/components/ui/empty-state"
import { InlineNotice } from "@/components/ui/inline-notice"
import { getGridViews } from "@/app/actions/data-grid"
import { serverRead } from "@/lib/server-read"
import { usePermissions } from "@/lib/permissions-context"
import { formatCount } from "@/lib/format/number"
import { formatRelative } from "@/lib/format/date"
import { getCellValue } from "@/lib/data-table-cells"
import { pickView, schemaColumns, type GridColumnDef, type GridViewConfig } from "@/lib/grid/column-model"
import { rootsOnlyFilter, type ChildRelation, type GroupRowFilter } from "@/lib/grid/grouping"
import { rowCardFilters, rowCardLayout, rowCardText } from "@/lib/mobile/row-card"
import { cn } from "@/lib/utils"
import { RowDetailDrawer } from "./row-detail-drawer"
import { AddRowSheet } from "./add-row-sheet"
import type { DataColumn } from "./lookup-config"

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are untyped JSON */

/**
 * Data on a phone. The desktop grid (components/data/data-grid.tsx) stays as
 * it is; below md these take over:
 *  - MobileTableList: the tables, searchable, as tappable rows;
 *  - MobileDataRows: a table's rows as cards (title + up to three key
 *    fields, lib/mobile/row-card.ts) following the grid view the person has
 *    open, with search, the view's choice filters, "Load more", and the
 *    row detail sheet (full screen on a phone).
 * Same reads and permissions as the grid (data.rowPage needs data.view; adding
 * needs data.manage_rows and, on a saved view, its "allow add").
 */

export function MobileTableList({ tables }: { tables: any[] }) {
  const [query, setQuery] = useState("")
  const q = query.trim().toLowerCase()
  const shown = q ? tables.filter((t) => `${t.name} ${t.description ?? ""}`.toLowerCase().includes(q)) : tables
  return (
    <div className="space-y-3" data-mobile-data-tables>
      <SearchInput value={query} onValueChange={setQuery} placeholder="Search tables" aria-label="Search tables" enterKeyHint="search" />
      {shown.length === 0 ? (
        <EmptyState size="sm" variant="no-results" title={`No tables match “${query.trim()}”`} action={{ label: "Clear search", onClick: () => setQuery("") }} />
      ) : (
        <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
          {shown.map((t) => (
            <li key={t.id}>
              <Link href={`/data/${t.id}`} className="flex min-h-14 items-center gap-3 px-3 py-2.5 active:bg-subtle" data-mobile-data-table={t.id}>
                <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary-wash text-primary-text"><Table2 className="size-4" aria-hidden /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-fg">{t.name}</span>
                  <span className="block truncate text-xs text-fg-muted">
                    {formatCount(t.row_count?.[0]?.count ?? 0)} rows{t.description ? ` · ${t.description}` : ""}
                  </span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-fg-subtle" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const PAGE = 25

export function MobileDataRows({ tableId, tenantId, columns, onTotal }: { tableId: string; tenantId: string; columns: DataColumn[]; onTotal?: (total: number) => void }) {
  const { can } = usePermissions()
  const tableColumns = useMemo(() => schemaColumns(columns), [columns])
  // The grid's views and the one this person has open (same storage key as the desktop grid).
  const { data: viewData } = useQuery({
    queryKey: ["data-grid-views", tableId],
    staleTime: 30_000,
    queryFn: async () => { const res = await getGridViews(tableId); return res.ok ? res.data.views : [] as GridViewConfig[] },
  })
  const views = useMemo(() => viewData ?? [], [viewData])
  const [viewId, setViewId] = useState<string | null>(null)
  useEffect(() => {
    try { const saved = localStorage.getItem(`ut-data-view:${tableId}`); if (saved) setViewId(saved) } catch { /* private mode */ }
  }, [tableId])
  const view = useMemo(() => pickView(views, viewId, tableColumns), [views, viewId, tableColumns])
  const chooseView = (id: string) => {
    setViewId(id)
    setFilterValues({})
    try { localStorage.setItem(`ut-data-view:${tableId}`, id) } catch { /* private mode */ }
  }
  const layout = useMemo(() => rowCardLayout(view.columns), [view])
  const filters = useMemo(() => rowCardFilters(view.columns, tableColumns), [view, tableColumns])
  const colByKey = useMemo(() => new Map(view.columns.map((c) => [c.key, c])), [view])
  const legacyColumns = useMemo(() => columns.filter((c) => c.name !== "ID" && c.name !== "Date Created"), [columns])
  const legacyByKey = useMemo(() => new Map(legacyColumns.map((c) => [c.key || c.name, c])), [legacyColumns])

  // A hierarchy lists its top level only, as the grid does.
  const { data: relationData } = useQuery({
    queryKey: ["data-child-relations", tableId],
    staleTime: 30_000,
    queryFn: async () => ((await serverRead("data.childRelations", { tableId })).data ?? { relations: [], available: false }) as { relations: ChildRelation[]; available: boolean },
  })
  const rootFilters = useMemo(() => rootsOnlyFilter(relationData?.relations ?? [], tableId, columns), [relationData, tableId, columns])

  const [searchText, setSearchText] = useState("")
  const [search, setSearch] = useState("")
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchText.trim()), 300)
    return () => clearTimeout(t)
  }, [searchText])
  const [filterValues, setFilterValues] = useState<Record<string, string>>({})
  const [limit, setLimit] = useState(PAGE)
  const chosenFilters: GroupRowFilter[] = useMemo(
    () => Object.entries(filterValues).filter(([, v]) => v !== "").map(([field, v]) => ({ field, operator: "in" as const, value: [v] })),
    [filterValues],
  )
  useEffect(() => setLimit(PAGE), [search, filterValues, view.id])
  const allFilters = [...rootFilters, ...chosenFilters]

  const { data, isPending, isError, isFetching } = useQuery({
    queryKey: ["custom-table-rows", tableId, "mobile", limit, search, JSON.stringify(allFilters)],
    placeholderData: (prev) => prev,
    queryFn: async () => {
      const { data, error } = await serverRead("data.rowPage", { tableId, limit: Math.min(limit, 500), offset: 0, search: search || undefined, filters: allFilters.length ? allFilters : undefined })
      if (error) throw new Error(error.message)
      return data as { rows: any[]; total: number; truncated?: boolean }
    },
  })
  const rows = data?.rows ?? []
  const total = data?.total ?? 0
  useEffect(() => { if (!search && !chosenFilters.length && data) onTotal?.(total) }, [data, total, search, chosenFilters.length, onTotal])

  const [detailId, setDetailId] = useState<string | null>(null)
  const detailRow = rows.find((r) => r.id === detailId) ?? null
  const saved = view.id !== "default"
  const canAdd = can("data.manage_rows") && (!saved || view.allow_add === true)
  const canAddRows = canAdd
  const [adding, setAdding] = useState(false)

  const text = (row: any, col: GridColumnDef | undefined) => {
    if (!col) return ""
    const legacy = legacyByKey.get(col.key) ?? { key: col.key, name: col.label }
    return rowCardText(getCellValue(row.data, legacy as any), col.control, { currency: col.control_options?.currency })
  }

  return (
    <div className={cn("space-y-3", canAddRows && "pb-16")} data-mobile-data-rows>
      <div className="sticky -top-4 z-10 -mx-4 space-y-2 bg-bg px-4 py-2">
        <SearchInput value={searchText} onValueChange={setSearchText} placeholder="Search rows" aria-label="Search rows" enterKeyHint="search" data-mobile-rows-search />
        {(views.length > 1 || filters.length > 0) && (
          <div className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] [&>*]:shrink-0" role="toolbar" aria-label="Filters">
            {views.length > 1 && (
              <Select size="sm" wrapperClassName="w-auto" aria-label="View" value={view.id} onChange={(e) => chooseView(e.target.value)}>
                {views.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </Select>
            )}
            {filters.map((f) => (
              <Select key={f.key} size="sm" wrapperClassName="w-auto" aria-label={f.label} value={filterValues[f.key] ?? ""}
                onChange={(e) => setFilterValues((prev) => ({ ...prev, [f.key]: e.target.value }))} data-mobile-rows-filter={f.key}>
                <option value="">{`Any ${f.label.toLowerCase()}`}</option>
                {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            ))}
          </div>
        )}
      </div>

      {isPending ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading rows">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[76px] rounded-lg" />)}</div>
      ) : isError ? (
        <InlineNotice tone="danger" message="The rows couldn’t be loaded." />
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-border bg-panel">
          {search || chosenFilters.length ? (
            <EmptyState size="sm" variant="no-results" title="No rows match" description="Try another search or filter."
              action={{ label: "Clear", onClick: () => { setSearchText(""); setFilterValues({}) } }} />
          ) : (
            <EmptyState size="sm" icon={Database} title="No rows yet" />
          )}
        </div>
      ) : (
        <>
          <p className="text-xs text-fg-muted" role="status">{search || chosenFilters.length ? `${formatCount(total)} matching` : `${formatCount(total)} rows`}</p>
          <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
            {rows.map((row) => {
              const title = text(row, layout.titleKey ? colByKey.get(layout.titleKey) : undefined) || `Row ${String(row.id).slice(0, 8)}`
              const fields = layout.fieldKeys.map((k) => ({ col: colByKey.get(k)!, value: text(row, colByKey.get(k)) })).filter((f) => f.value)
              return (
                <li key={row.id}>
                  <button type="button" onClick={() => setDetailId(row.id)} className="flex min-h-14 w-full items-start gap-3 px-3 py-2.5 text-left active:bg-subtle" data-mobile-row={row.id}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-fg">{title}</span>
                      {fields.length > 0 && (
                        <span className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                          {fields.map((f) => (
                            <span key={f.col.key} className="min-w-0 max-w-full truncate">
                              <span className="text-fg-muted">{f.col.label}: </span><span className="text-fg">{f.value}</span>
                            </span>
                          ))}
                        </span>
                      )}
                      {row.updated_at && <span className="mt-0.5 block text-2xs text-fg-subtle">Updated {formatRelative(row.updated_at)}</span>}
                    </span>
                    <ChevronRight className="mt-1 size-4 shrink-0 text-fg-subtle" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
          {rows.length < total && limit < 500 && (
            <Button variant="secondary" className="w-full" onClick={() => setLimit((n) => Math.min(500, n + PAGE))} loading={isFetching}>Load more</Button>
          )}
        </>
      )}

      {canAdd && (
        <Button className="fixed bottom-[calc(var(--ds-tabbar-h)+env(safe-area-inset-bottom)+0.75rem)] right-4 z-30 shadow-elev-2" leadingIcon={<Plus />} onClick={() => setAdding(true)} data-mobile-add-row>
          Add row
        </Button>
      )}
      <RowDetailDrawer open={detailId !== null} onOpenChange={(open) => { if (!open) setDetailId(null) }} row={detailRow} columns={legacyColumns} tableId={tableId} />
      {canAdd && <AddRowSheet open={adding} onOpenChange={setAdding} columns={legacyColumns} tableId={tableId} tenantId={tenantId} />}
    </div>
  )
}
