"use client"

import { Checkbox } from "@/components/ui/checkbox"
import { FormatExtrasEditor } from "./format-extras-editor"

/**
 * The designer's "API reference" source (data grid, table, list, record card,
 * record details, conversation, metric, KPI, goal, gauge, chart): the
 * reference picker (objects carry the Object badge), its declared inputs
 * mapped to text / tokens / page filters / where lists built from filters,
 * the results path (level picker over the reference's sample), caching and
 * "Allow app viewers"; and the column editor (ColumnPicker + label, format,
 * width per column). Model: lib/apps/reference-source.ts.
 */

import { useEffect, useState } from "react"
import { Plus, Trash2 } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { serverQuery } from "@/lib/server-read"
import { ColumnPicker, LevelPicker } from "@/components/integrations/column-picker"
import { LoadSampleButton } from "@/components/integrations/response-collection-picker"
import { levelFields } from "@/lib/data-sources/result-table"
import { BADGE_TONES, CARD_FIELD_FORMATS, REFERENCE_VALUE_TYPES, REFERENCE_WHERE_OPS, type ColumnFormat, type PageFilter, type ReferenceClause, type ReferenceInputValue } from "@/lib/apps/schema"
import { ObjectPicker } from "./object-picker"
import { RowLimitControl } from "@/components/integrations/row-limit-control"
import { DEFAULT_ROW_LIMIT_CEILING, REFERENCE_DEFAULT_WIDGET_ROWS } from "@/lib/custom-references/row-limit-constants"

interface Shape {
  id: string; name: string; inputs: Array<{ name: string; type: string; required: boolean; description: string | null; default_value: unknown }>; writes: boolean; template: string | null; sample: unknown
  /** The reference's own row limit (custom lists; null: none) and the workspace ceiling (lib/custom-references/row-limits). */
  row_limit?: number | null; row_limit_ceiling?: number
}

export function useReferenceShape(id: string | null) {
  return useQuery({ queryKey: ["apps", "referenceShape", id], enabled: !!id, queryFn: async () => (await serverQuery("apps.referenceShape", { id: id! })) as Shape | null, staleTime: 60_000 })
}

const L = ({ children }: { children: React.ReactNode }) => <span className="block text-xs font-medium text-fg">{children}</span>

export interface ReferenceConfigLike {
  reference_id?: unknown
  reference_inputs?: Record<string, ReferenceInputValue> | null
  results_path?: string | null
  allow_viewers?: boolean | null
  cache_ttl_s?: number | null
  reference_where?: ReferenceClause[] | null
  /** Rows one read keeps (Row limit): at most the reference's own limit and the workspace ceiling. */
  max_rows?: number | null
}

export function ReferenceSourceEditor({ app, config, onChange, filters, variables = [], onSample, levels = "lists", paging = false, rowLimit }: {
  app: string
  config: ReferenceConfigLike
  onChange: (patch: Partial<ReferenceConfigLike> & Record<string, unknown>) => void
  filters: readonly PageFilter[]
  variables?: readonly string[]
  /** The sample the column pickers read (the stored response sample, or one just loaded). */
  onSample?: (sample: unknown) => void
  levels?: "lists" | "objects"
  /** Grids: offer the {{page.*}} tokens. */
  paging?: boolean
  /** Offer the Row limit (max_rows): default for list widgets; metrics / KPIs over rows pass it. */
  rowLimit?: boolean
}) {
  const id = typeof config.reference_id === "string" ? config.reference_id : null
  const shape = useReferenceShape(id)
  const [loaded, setLoaded] = useState<unknown>(undefined)
  const sample = loaded !== undefined ? loaded : shape.data?.sample
  // The sample, for the column editors beside this one.
  useEffect(() => { if (sample !== undefined) onSample?.(sample) }, [sample]) // eslint-disable-line react-hooks/exhaustive-deps
  const inputs = config.reference_inputs ?? {}
  const setInput = (name: string, v: ReferenceInputValue | null) => {
    const next = { ...inputs }
    if (v === null || v === "") delete next[name]; else next[name] = v
    onChange({ reference_inputs: next })
  }
  const bindings = [...filters.map((f) => ({ value: f.id, label: `Filter: ${f.label}` })), ...variables.map((v) => ({ value: `var.${v}`, label: `Variable: ${v}` }))]
  return (
    <div className="space-y-2" data-reference-source>
      <div className="space-y-1"><L>API reference</L><ObjectPicker app={app} kind="reference" label="API reference" value={id} onChange={(v) => { onChange({ reference_id: v, reference_inputs: {} }); setLoaded(undefined) }} /></div>
      {shape.data?.writes && <p role="alert" className="text-2xs text-danger">This reference changes data — widgets only run read references. Pick a read (list / get / query / count) reference.</p>}
      {shape.data && shape.data.inputs.length > 0 && (
        <fieldset className="space-y-1.5 rounded-md border border-border p-2" data-reference-inputs>
          <legend className="px-1 text-xs font-medium text-fg">Inputs</legend>
          {shape.data.inputs.map((input) => {
            const v = inputs[input.name]
            const mode = v && typeof v === "object" ? ("build" in v ? "build" : "filter") : "text"
            const offerBuild = input.name === "where" || input.type === "object" || input.type === "array"
            return (
              <div key={input.name} className="space-y-1" data-reference-input={input.name}>
                <div className="flex items-center gap-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg" title={input.description ?? undefined}>{input.name}{input.required ? " *" : ""}</span>
                  <Select size="sm" aria-label={`${input.name}: value from`} className="w-40" value={mode}
                    onChange={(e) => setInput(input.name, e.target.value === "build" ? { build: [] } : e.target.value === "filter" ? { filter: bindings[0]?.value ?? "filter" } : "")}
                    options={[{ value: "text", label: "Text / tokens" }, { value: "filter", label: "A filter / variable" }, ...(offerBuild ? [{ value: "build", label: "Conditions from filters" }] : [])]} />
                </div>
                {mode === "text" && <Input size="sm" aria-label={input.name} value={typeof v === "string" ? v : ""} placeholder={input.description ?? (paging ? "Text, {{filter:id}}, {{page.size}}…" : "Text or {{filter:id}}")} onChange={(e) => setInput(input.name, e.target.value)} />}
                {mode === "filter" && v && typeof v === "object" && "filter" in v && (
                  <div className="grid grid-cols-3 gap-1">
                    <Select size="sm" aria-label="Filter" value={v.filter} onChange={(e) => setInput(input.name, { ...v, filter: e.target.value })} options={bindings.length ? bindings : [{ value: v.filter, label: v.filter }]} />
                    <Select size="sm" aria-label="Part" value={v.part ?? ""} onChange={(e) => setInput(input.name, { ...v, part: (e.target.value || undefined) as never })} options={[{ value: "", label: "Whole value" }, { value: "from", label: "Range start" }, { value: "to", label: "Range end" }]} />
                    <Select size="sm" aria-label="Send as" value={v.as ?? ""} onChange={(e) => setInput(input.name, { ...v, as: (e.target.value || undefined) as never })} options={[{ value: "", label: "As is" }, ...REFERENCE_VALUE_TYPES.map((t) => ({ value: t, label: t }))]} />
                  </div>
                )}
                {mode === "build" && v && typeof v === "object" && "build" in v && <WhereBuilder offerMemory clauses={v.build} bindings={bindings} onChange={(build) => setInput(input.name, { build })} />}
              </div>
            )
          })}
          <p className="text-2xs text-fg-muted">Tokens: {"{{me_email}}"}, {"{{me_id}}"}, {"{{filter:<id>}}"}, {"{{filter:var.<name>}}"}{paging ? <>, and for server paging {"{{page.size}}"}, {"{{page.cursor}}"}, {"{{page.offset}}"}, {"{{page.sort}}"}, {"{{page.q}}"}</> : null}. A condition whose filter is empty is left out.</p>
        </fieldset>
      )}
      {id && (
        <div className="space-y-1">
          <L>{levels === "objects" ? "The record at (response path)" : "Rows at (response path)"}</L>
          <Input size="sm" aria-label="Response path" value={config.results_path ?? ""} placeholder="e.g. rows, data.messages — empty: the whole response" onChange={(e) => onChange({ results_path: e.target.value.replace(/[^A-Za-z0-9_.[\]-]/g, "") || null })} />
          {sample !== undefined && sample !== null && <LevelPicker sample={sample} value={config.results_path} objects={levels === "objects"} onChange={(p) => onChange({ results_path: p || null })} />}
          {shape.data && <LoadSampleButton compact referenceId={id} inputs={shape.data.inputs.map((i) => ({ name: i.name, required: i.required, default_value: i.default_value, description: i.description ?? undefined }))}
            mappings={Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, typeof v === "string" ? v : undefined]))}
            onLoaded={(schema) => setLoaded(schema.sample)} />}
        </div>
      )}
      {id && (
        <fieldset className="space-y-1.5 rounded-md border border-border p-2" data-reference-where>
          <legend className="px-1 text-xs font-medium text-fg">Filter the returned rows</legend>
          <WhereBuilder clauses={config.reference_where ?? []} bindings={bindings} onChange={(build) => onChange({ reference_where: build.length ? build : null })} />
          <p className="text-2xs text-fg-muted">Applied after the read, in memory, to the rows it returns (up to the row limit below) — for APIs that take no filter inputs, or filters the source can’t combine. Dates compare as dates (ISO text, epoch milliseconds, Firestore timestamps). A condition whose filter is empty is left out.</p>
        </fieldset>
      )}
      {id && shape.data && (rowLimit ?? levels === "lists") && (() => {
        const ceiling = shape.data.row_limit_ceiling ?? DEFAULT_ROW_LIMIT_CEILING
        const own = shape.data.row_limit ?? null
        const max = own ?? ceiling
        return (
          <div className="space-y-1" data-reference-row-limit>
            <RowLimitControl testId="widget-row-limit" value={config.max_rows ?? null} max={max} onChange={(n) => onChange({ max_rows: n })}
              defaultLabel={own !== null ? `the reference’s ${own.toLocaleString("en-US")}` : `${REFERENCE_DEFAULT_WIDGET_ROWS.toLocaleString("en-US")} rows`} />
            <p className="text-2xs text-fg-muted">{own !== null
              ? `Rows one read keeps — charts and numbers count these. The reference returns at most ${own.toLocaleString("en-US")} (its own Row limit, set in the reference designer); a widget can only ask for fewer.`
              : `Rows one read keeps from the response — charts and numbers count these (at most ${ceiling.toLocaleString("en-US")}, the workspace ceiling).`}</p>
          </div>
        )
      })()}
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1"><L>Reuse responses (seconds)</L><Input size="sm" type="number" min={0} max={3600} value={config.cache_ttl_s ?? 60} onChange={(e) => onChange({ cache_ttl_s: Math.max(0, Math.min(3600, Math.floor(Number(e.target.value) || 0))) })} /></label>
      </div>
      <Switch checked={!!config.allow_viewers} onCheckedChange={(v) => onChange({ allow_viewers: v })} label="Allow app viewers to see this API data" />
      <p className="text-2xs text-fg-muted">The call uses the workspace’s connection and only read references run. Without this, only people with View integrations see the data; turning it on needs Manage references and is recorded in the audit log.</p>
    </div>
  )
}

function WhereBuilder({ clauses, bindings, onChange, offerMemory = false }: { clauses: ReferenceClause[]; bindings: Array<{ value: string; label: string }>; onChange: (c: ReferenceClause[]) => void; /** Input where lists: each clause may run in memory instead of on the source. */ offerMemory?: boolean }) {
  const set = (i: number, patch: Partial<ReferenceClause>) => onChange(clauses.map((c, j) => (j === i ? { ...c, ...patch } : c)))
  return (
    <div className="space-y-1" data-where-builder>
      {clauses.map((c, i) => (
        <div key={i} className="grid grid-cols-[1fr_5rem_1fr_auto] gap-1">
          <Input size="sm" aria-label="Field" value={c.field} placeholder="field" onChange={(e) => set(i, { field: e.target.value })} />
          <Select size="sm" aria-label="Operator" value={c.op ?? "=="} onChange={(e) => set(i, { op: e.target.value as ReferenceClause["op"] })} options={REFERENCE_WHERE_OPS.map((o) => ({ value: o, label: o }))} />
          {c.from
            ? <Select size="sm" aria-label="From" value={`${c.from.filter}|${c.from.part ?? ""}`} onChange={(e) => { const [filter, part] = e.target.value.split("|"); set(i, { from: e.target.value === "" ? null : { filter, ...(part ? { part: part as "from" | "to" } : {}) } }) }}
                options={[{ value: "", label: "Fixed value…" }, ...bindings.flatMap((b) => [{ value: `${b.value}|`, label: b.label }, { value: `${b.value}|from`, label: `${b.label} (start)` }, { value: `${b.value}|to`, label: `${b.label} (end)` }])]} />
            : <div className="flex gap-1"><Input size="sm" aria-label="Value" value={typeof c.value === "string" || typeof c.value === "number" ? String(c.value) : Array.isArray(c.value) ? c.value.join(",") : ""} placeholder="value" onChange={(e) => set(i, { value: e.target.value })} />{bindings.length > 0 && <Button size="sm" variant="ghost" onClick={() => set(i, { from: { filter: bindings[0].value }, value: null })}>Filter</Button>}</div>}
          <IconButton size="sm" label="Remove condition" icon={<Trash2 />} onClick={() => onChange(clauses.filter((_, j) => j !== i))} />
          {offerMemory && <Select size="sm" aria-label="Applied" className="col-span-2" value={c.apply ?? "server"} onChange={(e) => set(i, { apply: e.target.value === "memory" ? "memory" : undefined })} options={[{ value: "server", label: "Sent to the API" }, { value: "memory", label: "Applied in memory" }]} />}
          <Select size="sm" aria-label="Value type" className={offerMemory ? "col-span-2" : "col-span-2 col-start-3"} value={c.as ?? ""} onChange={(e) => set(i, { as: (e.target.value || undefined) as never })} options={[{ value: "", label: c.from?.part ? "Timestamp (default for dates)" : "Text (default)" }, ...REFERENCE_VALUE_TYPES.map((t) => ({ value: t, label: t }))]} />
        </div>
      ))}
      <Button size="sm" variant="ghost" leadingIcon={<Plus />} disabled={clauses.length >= 10} onClick={() => onChange([...clauses, { field: "", op: "==", from: bindings[0] ? { filter: bindings[0].value } : null }])}>Add a condition</Button>
    </div>
  )
}

const FORMAT_LABELS: Record<(typeof CARD_FIELD_FORMATS)[number], string> = {
  text: "As is", number: "Number", currency: "Currency", percent: "Percent", date: "Date", datetime: "Date and time", relative: "Time ago", badge: "Badge", boolean: "Yes / No", progress: "Progress bar",
  link: "Link", email: "Email", phone: "Phone", image: "Image", html: "HTML (sandboxed preview)", qr: "QR code", gallery: "Gallery (images / files)", links: "Links (file chips)", icon: "Icon (by name)", color: "Colour swatch",
}

/** Columns from a reference: pick them (ColumnPicker over the sample at the results path), then label, format and width each. */
export function ReferenceColumnsEditor({ sample, path, columns, formats, onChange, max = 30 }: {
  sample: unknown
  path: string | null | undefined
  columns: string[]
  formats: Record<string, ColumnFormat> | null | undefined
  onChange: (patch: { columns?: string[]; formats?: Record<string, ColumnFormat> | null }) => void
  max?: number
}) {
  const fields = sample !== undefined && sample !== null ? levelFields(sample, path) : []
  const f = formats ?? {}
  const setFormat = (key: string, patch: Partial<ColumnFormat> | null) => {
    const next = { ...f }
    if (patch === null) delete next[key]; else next[key] = { ...(next[key] ?? {}), ...patch } as ColumnFormat
    onChange({ formats: Object.keys(next).length ? next : null })
  }
  return (
    <div className="space-y-2" data-reference-columns>
      <L>Columns</L>
      <ColumnPicker groups={[{ fields }]} max={max} freeText value={columns.map((c) => ({ path: c, name: c.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40) }))}
        onChange={(list) => onChange({ columns: list.map((c) => c.path) })} emptyText="Load a sample to pick columns from a real answer — or type their paths." />
      {columns.map((key) => {
        const cf = f[key] ?? {}
        return (
          <div key={key} className="space-y-1 rounded border border-border p-1.5" data-column-settings={key}>
            <div className="grid grid-cols-[1fr_7rem_4.5rem] gap-1">
              <Input size="sm" aria-label={`${key}: label`} value={cf.label ?? ""} placeholder={key} onChange={(e) => setFormat(key, { label: e.target.value || undefined })} />
              <Select size="sm" aria-label={`${key}: format`} value={cf.format ?? "text"} onChange={(e) => setFormat(key, { format: e.target.value === "text" ? undefined : e.target.value as ColumnFormat["format"] })} options={CARD_FIELD_FORMATS.map((v) => ({ value: v, label: FORMAT_LABELS[v] }))} />
              <Input size="sm" type="number" aria-label={`${key}: width`} placeholder="Width" value={cf.width ?? ""} onChange={(e) => { const n = Math.floor(Number(e.target.value)); setFormat(key, { width: n >= 48 && n <= 800 ? n : undefined }) }} />
            </div>
            {cf.format === "icon" && <Select size="sm" aria-label={`${key}: icon set`} value={cf.icon_set ?? "lucide"} onChange={(e) => setFormat(key, { icon_set: e.target.value === "material" ? "material" : undefined })} options={[{ value: "lucide", label: "Icons: lucide" }, { value: "material", label: "Icons: Material Symbols (school, emoji_events …)" }]} />}
            {(cf.format === "currency" || cf.format === "number") && <Switch checked={!!cf.minor_units} onCheckedChange={(v) => setFormat(key, { minor_units: v || undefined })} label="In cents (÷ 100)" />}
            {(cf.format === "datetime" || cf.format === "relative") && <Input size="sm" aria-label="Time zone" value={cf.time_zone ?? ""} placeholder="Time zone (default: the viewer’s), e.g. Pacific/Auckland" onChange={(e) => setFormat(key, { time_zone: e.target.value || undefined })} />}
            {(cf.format === "datetime" || cf.format === "relative") && <Input size="sm" aria-label="Time zone field" value={cf.time_zone_field ?? ""} placeholder="…or the row’s own zone field, e.g. timeZone (shows MST / NZDT)" onChange={(e) => setFormat(key, { time_zone_field: e.target.value || undefined })} />}
            {cf.format === "currency" && <Input size="sm" aria-label="Currency" value={cf.currency ?? ""} placeholder="Currency (USD)" maxLength={3} onChange={(e) => { const v = e.target.value.toUpperCase(); setFormat(key, { currency: /^[A-Z]{3}$/.test(v) ? v : undefined }) }} />}
            {(cf.format === "badge" || cf.format === "boolean" || !cf.format || cf.format === "text") && <Input size="sm" aria-label="Value labels" defaultValue={Object.entries(cf.labels ?? {}).map(([k, t]) => `${k}=${t}`).join(", ")} placeholder={cf.format === "boolean" ? "Labels: true=Verified, false=Not yet" : "Labels: under_review=Under review, walk_in=Walk-in"}
              onBlur={(e) => { const labels = Object.fromEntries(e.target.value.split(",").map((p) => p.split("=").map((x) => x.trim())).filter(([k, t]) => k && t)); setFormat(key, { labels: Object.keys(labels).length ? labels : undefined }) }} />}
            {cf.format === "badge" && (
              <Input size="sm" aria-label="Badge colours" value={Object.entries(cf.tones ?? {}).map(([k, t]) => `${k}=${t}`).join(", ")} placeholder={`open=info, resolved=success (${BADGE_TONES.join(" / ")})`}
                onChange={(e) => setFormat(key, { tones: Object.fromEntries(e.target.value.split(",").map((p) => p.split("=").map((x) => x.trim())).filter(([k, t]) => k && (BADGE_TONES as readonly string[]).includes(t))) as ColumnFormat["tones"] })} />
            )}
            <FormatExtrasEditor name={key} value={cf} onChange={(patch) => setFormat(key, patch)} />
          </div>
        )
      })}
    </div>
  )
}

interface LookupLike { column: string; label?: string | null; hidden?: boolean; reference_id: string; reference_inputs?: Record<string, ReferenceInputValue> | null; results_path?: string | null; key_field: string; match_field?: string | null; aggregate?: "value" | "count" | "sum" | "min" | "max" | "avg" | null; field?: string | null }
interface ComputedLike { column: string; label?: string | null; expression: string; hidden?: boolean }

/**
 * Grid columns from another reference (joined by a key: a host's name by
 * hostId, a user's bookings count) and computed columns (expressions over
 * the row) — lib/services/app-reference-lookups.ts.
 */
export function LookupColumnsEditor({ app, lookups, computed, onChange, computedOnly = false }: { app: string; lookups: readonly LookupLike[]; computed: readonly ComputedLike[]; onChange: (patch: { lookups?: LookupLike[] | null; computed?: ComputedLike[] | null }) => void; /** Computed fields only (card view, record details). */ computedOnly?: boolean }) {
  const setL = (i: number, patch: Partial<LookupLike>) => onChange({ lookups: lookups.map((l, j) => (j === i ? { ...l, ...patch } : l)) })
  const setC = (i: number, patch: Partial<ComputedLike>) => onChange({ computed: computed.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  return (
    <div className="space-y-2" data-lookup-columns>
      {!computedOnly && <fieldset className="space-y-2 rounded-md border border-border p-2">
        <legend className="px-1 text-xs font-medium text-fg">Lookup columns (from another reference)</legend>
        {lookups.map((l, i) => {
          const input = Object.entries(l.reference_inputs ?? {}).find(([, v]) => typeof v === "string" && v.includes("{{key}}"))
          return (
            <div key={i} className="space-y-1 rounded border border-border p-1.5" data-lookup={l.column}>
              <div className="grid grid-cols-[1fr_1fr_auto] gap-1">
                <Input size="sm" aria-label="Column" className="font-mono" value={l.column} placeholder="host_name" onChange={(e) => setL(i, { column: e.target.value.replace(/[^A-Za-z0-9_.]/g, "") })} />
                <Input size="sm" aria-label="Heading" value={l.label ?? ""} placeholder="Heading" onChange={(e) => setL(i, { label: e.target.value || null })} />
                <IconButton size="sm" label="Remove lookup" icon={<Trash2 />} onClick={() => onChange({ lookups: lookups.filter((_, j) => j !== i).length ? lookups.filter((_, j) => j !== i) : null })} />
              </div>
              <ObjectPicker app={app} kind="reference" label="Lookup reference" value={l.reference_id || null} onChange={(v) => setL(i, { reference_id: v ?? "" })} />
              <div className="grid grid-cols-2 gap-1">
                <Input size="sm" aria-label="Row key field" value={l.key_field} placeholder="Row's key field, e.g. hostId" onChange={(e) => setL(i, { key_field: e.target.value })} />
                <Select size="sm" aria-label="Show" value={l.aggregate ?? "value"} onChange={(e) => setL(i, { aggregate: e.target.value as LookupLike["aggregate"] })} options={[["value", "A field of the match"], ["count", "Count of matches"], ["sum", "Sum of a field"], ["avg", "Average of a field"], ["min", "Smallest"], ["max", "Largest"]].map(([value, label]) => ({ value, label }))} />
                {(l.aggregate ?? "value") !== "count" && <Input size="sm" aria-label="Field" value={l.field ?? ""} placeholder={(l.aggregate ?? "value") === "value" ? "Field to show, e.g. displayName" : "Field, e.g. amount"} onChange={(e) => setL(i, { field: e.target.value || null })} />}
                <Input size="sm" aria-label="Rows at" value={l.results_path ?? ""} placeholder="Rows at (response path)" onChange={(e) => setL(i, { results_path: e.target.value.replace(/[^A-Za-z0-9_.[\]-]/g, "") || null })} />
              </div>
              <div className="grid grid-cols-2 gap-1">
                <Input size="sm" aria-label="Per-key input" value={input ? `${input[0]}=${String(input[1])}` : ""} placeholder="Per key: input=template, e.g. document_path=users/{{key}}"
                  onChange={(e) => { const [name, ...rest] = e.target.value.split("="); const others = Object.fromEntries(Object.entries(l.reference_inputs ?? {}).filter(([, v]) => !(typeof v === "string" && v.includes("{{key}}")))); setL(i, { reference_inputs: name?.trim() && rest.length ? { ...others, [name.trim()]: rest.join("=") } : others }) }} />
                {!input && <Input size="sm" aria-label="Match field" value={l.match_field ?? ""} placeholder="Matched on (default id)" onChange={(e) => setL(i, { match_field: e.target.value || null })} />}
              </div>
              <Checkbox checked={!!l.hidden} onChange={(e) => setL(i, { hidden: e.target.checked || undefined })} label="Hidden: only for a second line, colours, sort or search" className="text-2xs" data-lookup-hidden={l.column} />
            </div>
          )
        })}
        <Button size="sm" variant="ghost" leadingIcon={<Plus />} disabled={lookups.length >= 8} onClick={() => onChange({ lookups: [...lookups, { column: `lookup_${lookups.length + 1}`, reference_id: "", key_field: "", aggregate: "value" }] })}>Add a lookup column</Button>
        <p className="text-2xs text-fg-muted">Without a per-key input the reference is read once and its rows matched (they sort and search). With one ({"{{key}}"} in an input), it is read for each key shown (up to 50 per page).</p>
      </fieldset>}
      <fieldset className="space-y-1.5 rounded-md border border-border p-2">
        <legend className="px-1 text-xs font-medium text-fg">{computedOnly ? "Computed fields" : "Computed columns"}</legend>
        {computed.map((c, i) => (
          <div key={i} className="space-y-0.5" data-computed={c.column}>
            <div className="grid grid-cols-[8rem_1fr_auto] gap-1">
              <Input size="sm" aria-label="Column" className="font-mono" value={c.column} placeholder="conversion" onChange={(e) => setC(i, { column: e.target.value.replace(/[^A-Za-z0-9_.]/g, "") })} />
              <Input size="sm" aria-label="Expression" className="font-mono" value={c.expression} placeholder="{{=ROUND(bookings / views * 100, 1)}}" onChange={(e) => setC(i, { expression: e.target.value })} />
              <IconButton size="sm" label="Remove computed column" icon={<Trash2 />} onClick={() => onChange({ computed: computed.filter((_, j) => j !== i).length ? computed.filter((_, j) => j !== i) : null })} />
            </div>
            {!computedOnly && <Checkbox checked={!!c.hidden} onChange={(e) => setC(i, { hidden: e.target.checked || undefined })} label="Hidden: only for a second line, colours, sort or search" className="text-2xs" data-computed-hidden={c.column} />}
          </div>
        ))}
        <Button size="sm" variant="ghost" leadingIcon={<Plus />} disabled={computed.length >= 10} onClick={() => onChange({ computed: [...computed, { column: `computed_${computed.length + 1}`, expression: "" }] })}>Add a computed column</Button>
        <p className="text-2xs text-fg-muted">Fields of the row (and its lookup columns) by name: {"{{=a / b}}"}, {"{{first}} {{last}}"}. Format them like any column.</p>
      </fieldset>
    </div>
  )
}
