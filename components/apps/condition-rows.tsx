"use client"

import { Plus, Trash2 } from "lucide-react"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { DATA_TABLE_OPERATORS, DATA_TABLE_OPERATOR_LABELS, type DataTableOperator } from "@/lib/forms/data-table"

/**
 * A flat condition group editor for widget settings (button "Show only when"
 * / "Disable when"): rows of value path (var.x, filter.x, param.x,
 * sys.user.email, widget.<id>.selected…) · operator · value, matched all /
 * any. The rules' condition groups (lib/apps/rules.ts conditionGroupSchema),
 * so nested groups made elsewhere (app spec) are kept as they are.
 */
export interface FlatCondition { column: string; operator: DataTableOperator; value?: string }
export interface ConditionGroupValue { match: "all" | "any"; conditions: Array<FlatCondition | { match: "all" | "any"; conditions: FlatCondition[] }> }

const NO_VALUE = new Set<DataTableOperator>(["is_set", "is_not_set"])

export function ConditionRows({ label, value, onChange }: { label: string; value: ConditionGroupValue | null | undefined; onChange: (next: ConditionGroupValue | null) => void }) {
  const group = value ?? null
  const rows = group?.conditions ?? []
  const setRow = (i: number, row: FlatCondition) => onChange({ match: group?.match ?? "all", conditions: rows.map((r, j) => (j === i ? row : r)) })
  const remove = (i: number) => { const next = rows.filter((_, j) => j !== i); onChange(next.length ? { match: group?.match ?? "all", conditions: next } : null) }
  return (
    <div className="space-y-1" data-condition-rows={label}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs font-medium text-fg">{label}</span>
        {rows.length > 1 && <Select size="sm" aria-label={`${label}: match`} value={group?.match ?? "all"} onChange={(e) => onChange({ match: e.target.value as "all" | "any", conditions: rows })} options={[{ value: "all", label: "All of" }, { value: "any", label: "Any of" }]} />}
      </div>
      {rows.map((r, i) => "conditions" in r
        ? <p key={i} className="text-2xs text-fg-muted">A nested group (edit it in the app spec)</p>
        : (
          <div key={i} className="grid grid-cols-[1fr_auto_1fr_auto] items-center gap-1">
            <Input size="sm" aria-label={`${label}: value`} className="font-mono" value={r.column} placeholder="var.p_active" onChange={(e) => setRow(i, { ...r, column: e.target.value })} />
            <Select size="sm" aria-label={`${label}: operator`} value={r.operator} onChange={(e) => setRow(i, { ...r, operator: e.target.value as DataTableOperator })} options={DATA_TABLE_OPERATORS.map((o) => ({ value: o, label: DATA_TABLE_OPERATOR_LABELS[o] }))} />
            {NO_VALUE.has(r.operator) ? <span /> : <Input size="sm" aria-label={`${label}: compare with`} value={r.value ?? ""} placeholder="Yes or {{filter.x}}" onChange={(e) => setRow(i, { ...r, value: e.target.value })} />}
            <IconButton size="sm" label={`${label}: remove condition`} icon={<Trash2 />} onClick={() => remove(i)} />
          </div>
        ))}
      <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => onChange({ match: group?.match ?? "all", conditions: [...rows, { column: "var.", operator: "eq", value: "" }] })}><Plus size={11} aria-hidden /> Add a condition</button>
    </div>
  )
}
