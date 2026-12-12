"use client"

import { useQuery } from "@tanstack/react-query"
import { Field } from "@/components/ui/field"
import { Select } from "@/components/ui/select"
import { serverQuery } from "@/lib/server-read"
import type { PageFilter, WidgetConfig } from "@/lib/apps/schema"
import { MAIN_REPORT_WIDGET } from "@/lib/home/report-widgets"
import { ALL_FILTER, normaliseWidgetFilter } from "@/lib/reports/widget-filters"
import { WidgetFilterEditor, reportFilterFields } from "@/components/reports/widget-filter-editor"
import { ObjectPicker } from "./object-picker"
import { useAppDecls } from "./value-source"

/* eslint-disable @typescript-eslint/no-explicit-any -- saved report config */

/** A saved report's widgets: its summary charts and number cards, then its main chart / table. */
export function reportWidgetOptions(report: { name?: string; config?: any } | null | undefined): Array<{ value: string; label: string }> {
  const config = report?.config ?? {}
  const charts = (Array.isArray(config.charts) ? config.charts : []).filter((c: any) => c && typeof c.id === "string")
    .map((c: any) => ({ value: c.id, label: `${c.type === "number" ? "Number" : "Chart"}: ${c.title ?? c.id}` }))
  const main = config.visualization && config.visualization !== "table" ? `Main chart${config.chart_style?.chart_title ? `: ${config.chart_style.chart_title}` : ""}` : "Main table"
  return [...charts, { value: MAIN_REPORT_WIDGET, label: main }]
}

/**
 * Settings of an app's report widget: browse reports → pick one of its
 * widgets (the canvas previews it live), then "All" / "Filtered by" with
 * values that can bind to this page's filters, parameters and variables.
 */
export function ReportWidgetSettings({ app, config, onChange, filters }: {
  app: string
  config: WidgetConfig<"report_widget">
  onChange: (patch: Partial<WidgetConfig<"report_widget">>) => void
  filters: readonly PageFilter[]
}) {
  const decls = useAppDecls()
  const reportId = config.report_id ?? null
  const report = useQuery({ queryKey: ["report", reportId], queryFn: () => serverQuery("reports.get", { id: reportId! }), enabled: !!reportId, retry: false })
  const options = reportWidgetOptions(report.data as any)
  const bindings = [
    ...filters.map((f) => ({ id: f.id, label: `Page filter: ${(f as { label?: string }).label || f.id}` })),
    ...decls.params.map((p) => ({ id: `param.${p.name}`, label: `Parameter: ${p.label || p.name}` })),
    ...decls.variables.map((v) => ({ id: `var.${v.name}`, label: `Variable: ${v.label || v.name}` })),
  ]
  return (
    <div className="space-y-3" data-report-widget-settings>
      <Field label="Report">
        <ObjectPicker app={app} kind="report" label="Report" value={reportId} onChange={(v: string | null) => onChange({ report_id: v, widget_id: v === reportId ? config.widget_id : null })} />
      </Field>
      {reportId && (
        <Field label="Widget" description={report.isError ? "This report isn’t available to you." : "The canvas shows it as viewers will see it (with their own access)."}>
          <Select size="sm" value={config.widget_id ?? ""} placeholder="Choose a widget" options={options} onChange={(e) => onChange({ widget_id: e.target.value || null })} />
        </Field>
      )}
      {reportId && config.widget_id && (
        <WidgetFilterEditor value={normaliseWidgetFilter(config.filters ?? ALL_FILTER)} onChange={(f) => onChange({ filters: f })}
          fields={reportFilterFields((report.data as any)?.config)} bindings={bindings} />
      )}
    </div>
  )
}
