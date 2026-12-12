"use client"

/**
 * "Row limit": the most rows a reference read returns (the reference
 * designer) or a widget keeps (app widget settings). Presets 100 … 50,000 or
 * a custom number, never above `max` (the reference's own limit for a widget,
 * the workspace ceiling for a reference). Empty = the default. Rules:
 * lib/custom-references/row-limits.ts.
 */

import { useState } from "react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { ROW_LIMIT_PRESETS } from "@/lib/custom-references/row-limit-constants"

const fmt = (n: number) => n.toLocaleString("en-US")

export function RowLimitControl({ value, onChange, max, defaultLabel, label = "Row limit", testId }: {
  /** The stored limit; null = the default. */
  value: number | null | undefined
  onChange: (next: number | null) => void
  /** The highest allowed (ceiling, or the reference's own limit). */
  max: number
  /** What "Default" means here, e.g. "1,000 rows" or "The reference's limit (10,000)". */
  defaultLabel: string
  label?: string
  testId?: string
}) {
  const presets = ROW_LIMIT_PRESETS.filter((n) => n <= max)
  const isPreset = value != null && (presets as readonly number[]).includes(value)
  const [custom, setCustom] = useState(value != null && !isPreset)
  const mode = value == null ? "" : custom || !isPreset ? "custom" : String(value)
  const over = value != null && value > max
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid={testId ?? "row-limit"}>
      <span className="font-medium text-fg">{label}</span>
      <Select size="sm" aria-label={label} className="w-44" value={mode}
        onChange={(e) => {
          const v = e.target.value
          if (v === "custom") { setCustom(true); onChange(value ?? Math.min(max, 1000)); return }
          setCustom(false)
          onChange(v ? Number(v) : null)
        }}
        options={[{ value: "", label: `Default (${defaultLabel})` }, ...presets.map((n) => ({ value: String(n), label: `${fmt(n)} rows` })), { value: "custom", label: "Custom…" }]} />
      {mode === "custom" && (
        <Input size="sm" className="w-24" inputMode="numeric" aria-label={`${label} (custom)`} value={value == null ? "" : String(value)}
          onChange={(e) => {
            const n = Math.floor(Number(e.target.value.replace(/\D/g, "")))
            onChange(Number.isFinite(n) && n >= 1 ? Math.min(n, max) : null)
          }} />
      )}
      <span className="text-2xs text-fg-muted">{over ? `Reads at most ${fmt(max)} rows (the ceiling).` : `Up to ${fmt(max)}.`}</span>
    </div>
  )
}
