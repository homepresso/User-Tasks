"use client"

import { Plus, Trash2 } from "lucide-react"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { BADGE_TONES, type ColumnFormat } from "@/lib/apps/schema"
import { ConditionRows, type ConditionGroupValue } from "./condition-rows"

type Extras = Pick<ColumnFormat, "empty_text" | "secondary" | "secondary_format" | "avatar" | "tone_rules">
const SECOND_FORMATS = [["text", "As written"], ["relative", "Relative time"], ["date", "Date"], ["datetime", "Date and time"], ["number", "Number"], ["currency", "Money"], ["percent", "Percent"]] as const

/**
 * A column / field format's extras (lib/apps/field-format.ts): a second
 * muted line from another field, an avatar (initials or an image field),
 * a placeholder for empty values and tone rules over the row. Shared by the
 * reference column settings, the table grid's column formats and record
 * details fields.
 */
export function FormatExtrasEditor({ name, value, onChange }: { name: string; value: Extras; onChange: (patch: Partial<Extras>) => void }) {
  const rules = value.tone_rules ?? []
  const setRules = (next: NonNullable<Extras["tone_rules"]>) => onChange({ tone_rules: next.length ? next : undefined })
  const count = [value.secondary, value.avatar, value.empty_text, rules.length].filter(Boolean).length
  return (
    <details className="rounded bg-subtle p-1.5 text-xs" data-format-extras={name}>
      <summary className="cursor-pointer text-fg-muted">Second line, avatar, empty text, colours{count ? ` (${count})` : ""}</summary>
      <div className="mt-1.5 space-y-1.5">
        <div className="grid grid-cols-[1fr_8rem] gap-1">
          <Input size="sm" aria-label={`${name}: second line field`} value={value.secondary ?? ""} placeholder="Second line: a field, e.g. email or a computed column" onChange={(e) => onChange({ secondary: e.target.value.trim() || undefined })} />
          <Select size="sm" aria-label={`${name}: second line format`} value={value.secondary_format ?? "text"} disabled={!value.secondary} onChange={(e) => onChange({ secondary_format: e.target.value === "text" ? undefined : e.target.value as Extras["secondary_format"] })} options={SECOND_FORMATS.map(([v, l]) => ({ value: v, label: l }))} />
        </div>
        <div className="grid grid-cols-[auto_1fr] items-center gap-2">
          <Switch checked={!!value.avatar} onCheckedChange={(on) => onChange({ avatar: on ? true : undefined })} label="Avatar" />
          {value.avatar && <Input size="sm" aria-label={`${name}: avatar image field`} value={value.avatar === true ? "" : value.avatar} placeholder="Image field (https URL); initials when empty" onChange={(e) => onChange({ avatar: e.target.value.trim() || true })} />}
        </div>
        <Input size="sm" aria-label={`${name}: empty text`} value={value.empty_text ?? ""} maxLength={120} placeholder="When empty, e.g. No reviews (default —)" onChange={(e) => onChange({ empty_text: e.target.value || undefined })} />
        <div className="space-y-1">
          <span className="text-2xs font-medium text-fg">Colour when (first match wins)</span>
          <p className="text-2xs text-fg-muted">To compare with another field of the row, type it as the value: {"{{row.maxStudents}}"} (students ≥ capacity).</p>
          {rules.map((r, i) => (
            <div key={i} className="space-y-1 rounded border border-border bg-panel p-1.5" data-tone-rule={i}>
              <div className="flex items-center gap-1">
                <Select size="sm" aria-label={`${name}: rule ${i + 1} colour`} value={r.tone} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, tone: e.target.value as typeof r.tone } : x)))} options={BADGE_TONES.map((t) => ({ value: t, label: t }))} />
                <span className="flex-1" />
                <IconButton size="sm" label={`${name}: remove rule ${i + 1}`} icon={<Trash2 />} onClick={() => setRules(rules.filter((_, j) => j !== i))} />
              </div>
              <ConditionRows label={`Rule ${i + 1}: when (row.<field>)`} value={r.when as ConditionGroupValue}
                onChange={(g) => (g?.conditions.length ? setRules(rules.map((x, j) => (j === i ? { ...x, when: g as typeof r.when } : x))) : setRules(rules.filter((_, j) => j !== i)))} />
            </div>
          ))}
          {rules.length < 10 && <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => setRules([...rules, { tone: "danger", when: { match: "all", conditions: [{ column: "row.", operator: "eq", value: "" }] } }])}><Plus size={11} aria-hidden /> Add a colour rule</button>}
        </div>
      </div>
    </details>
  )
}
