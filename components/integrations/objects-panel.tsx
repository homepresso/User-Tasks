"use client"

/**
 * Integrations → Objects: composite objects that join data tables and/or
 * references (lib/objects/model). List, create, edit, test, generate
 * references and delete — all through app/actions/integration-objects
 * (lib/services/objects). The builder validates with the same rules as the
 * server (objectSourceIssues) and can test the draft before it is saved.
 */

import { useMemo, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowDown, ArrowUp, ArrowUpRight, Box, LayoutGrid, Link2, List, MoreHorizontal, Pencil, Play, Plus, Table, Trash2, Wand2, X,
} from "lucide-react"
import { serverRead } from "@/lib/server-read"
import { usePermissions } from "@/lib/permissions-context"
import { useSubmitGuard } from "@/hooks/use-submit-guard"
import { cn } from "@/lib/utils"
import { plural } from "@/lib/format/plural"
import { formatAbsolute, formatRelative } from "@/lib/format/date"
import { Card } from "@/components/ui/card"
import { Input, SearchInput } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Select } from "@/components/ui/select"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { IconButton } from "@/components/ui/icon-button"
import { Badge, Tag } from "@/components/ui/badge"
import { Field } from "@/components/ui/field"
import { Dialog as UIDialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { EmptyState } from "@/components/ui/empty-state"
import { Tooltip } from "@/components/ui/tooltip"
import { InlineNotice } from "@/components/ui/inline-notice"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Table as DataTable, TableSkeleton, TBody, TD, TDActions, TH, THead, TR } from "@/components/ui/table"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ResultView } from "@/components/integrations/result-view"
import {
  createIntegrationObject, deleteIntegrationObject, generateIntegrationObjectReferences, testIntegrationObject, updateIntegrationObject,
} from "@/app/actions/integration-objects"
import {
  OBJECT_COLUMN_LIMIT, OBJECT_JOIN_LABELS, OBJECT_LIMITS, aliasFromName, defaultObjectColumns, displayReferenceName, isObjectReference, normalizeObjectConfig, objectConfigIssues, objectSourceIssues,
  referenceObjectFields, referenceRowFields, suggestJoinFields, tableObjectFields,
  type ObjectField, type ObjectJoinType, type ObjectShape, type ObjectSourceIssue,
} from "@/lib/objects/model"
import { ColumnPicker, LevelPicker, type ColumnGroup } from "@/components/integrations/column-picker"
import { levelFields, suggestLevel, type PickedColumn } from "@/lib/data-sources/result-table"
import { customKindOf } from "@/lib/custom-references/types"

/* eslint-disable @typescript-eslint/no-explicit-any -- rows as the reads return them */

/** A source as the builder edits it (camelCase, what the server accepts). */
interface DraftSource {
  key: string
  sourceType: "table" | "reference"
  tableId?: string
  referenceId?: string
  alias: string
  isPrimary: boolean
  joinType?: ObjectJoinType
  joinOnLocal?: string
  joinOnForeign?: string
  joinToAlias?: string
  /** The alias was typed (it no longer follows the source's name). */
  aliasEdited?: boolean
}

interface DraftObject {
  id: string | null
  name: string
  description: string
  sources: DraftSource[]
  /** New objects: flat rows; saved objects keep theirs (nested unless switched). */
  shape: ObjectShape
  /** Flat columns (null = every field, the join keys once). */
  columns: PickedColumn[] | null
  /** Reference sources: the JSON level their rows come from. */
  levels: Record<string, string>
}

const JOIN_OPTIONS = (["left", "inner", "right", "full", "cross"] as const).map((value) => ({ value, label: OBJECT_JOIN_LABELS[value] }))
const JOIN_WORD: Record<string, string> = { left: "LEFT JOIN", inner: "INNER JOIN", right: "RIGHT JOIN", full: "FULL JOIN", cross: "CROSS JOIN" }

function draftFromObject(obj: any | null): DraftObject {
  if (!obj) return { id: null, name: "", description: "", sources: [], shape: "flat", columns: null, levels: {} }
  const config = normalizeObjectConfig(obj.config)
  const rows = [...(obj.sources ?? [])].sort((a: any, b: any) => Number(b.is_primary) - Number(a.is_primary) || (a.sort_order ?? 0) - (b.sort_order ?? 0))
  return {
    id: obj.id,
    name: obj.name ?? "",
    description: obj.description ?? "",
    sources: rows.map((s: any) => ({
      key: s.id ?? globalThis.crypto.randomUUID(),
      sourceType: s.source_type,
      tableId: s.table_id ?? undefined,
      referenceId: s.reference_id ?? undefined,
      alias: s.alias ?? "",
      isPrimary: Boolean(s.is_primary),
      joinType: s.join_type ?? undefined,
      joinOnLocal: s.join_on_local ?? undefined,
      joinOnForeign: s.join_on_foreign ?? undefined,
      joinToAlias: s.join_to_alias ?? undefined,
      aliasEdited: true,
    })),
    shape: config.shape === "flat" ? "flat" : "nested",
    columns: config.columns?.map((c) => ({ group: c.alias, path: c.field, name: c.name, ...(c.type ? { type: c.type } : {}) })) ?? null,
    levels: config.levels ?? {},
  }
}

/** shape / columns / levels as the actions take them. */
function configPayload(draft: DraftObject) {
  return {
    shape: draft.shape,
    columns: draft.shape === "flat" && draft.columns ? draft.columns.map((c) => ({ alias: c.group ?? "", field: c.path, name: c.name, ...(c.type ? { type: c.type } : {}) })) : null,
    levels: Object.keys(draft.levels).length ? draft.levels : null,
  }
}

/** What the actions take (no builder-only keys). */
function sourcesPayload(sources: DraftSource[]) {
  return sources.map(({ key: _key, aliasEdited: _edited, ...source }) => ({
    ...source,
    joinType: source.isPrimary ? undefined : source.joinType ?? "left",
  }))
}

function fieldLabel(field: ObjectField) {
  return field.label && field.label !== field.key ? `${field.label} (${field.key})` : field.key
}

// ─── Panel ───────────────────────────────────────────────────────────────

export function ObjectsPanel({ references }: { references: any[] }) {
  const queryClient = useQueryClient()
  const { can } = usePermissions()
  const canEdit = can("integrations.edit")
  const canTest = can("integrations.test") || canEdit
  const canGenerate = can("integrations.manage_references")
  const canDelete = can("integrations.delete")
  const [search, setSearch] = useState("")
  const [viewMode, setViewMode] = useState<"cards" | "list">("cards")
  const [sourceFilter, setSourceFilter] = useState<"all" | "tables" | "mixed">("all")
  const [sortBy, setSortBy] = useState<"name" | "sources" | "updated_at">("updated_at")
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc")
  const [builder, setBuilder] = useState<DraftObject | null>(null)
  const [testTarget, setTestTarget] = useState<any | null>(null)
  const [notice, setNotice] = useState<{ tone: "success" | "warning" | "danger"; message: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null)

  const { data: objects = [], isLoading, isError } = useQuery({
    queryKey: ["integration-objects"],
    queryFn: async () => {
      const result = await serverRead("integrations.objects")
      if (result.error) throw new Error(result.error.message)
      return (result.data ?? []) as any[]
    },
  })

  const { data: tables = [] } = useQuery({
    queryKey: ["custom-tables-for-objects"],
    queryFn: async () => ((await serverRead("integrations.objectTables")).data ?? []) as any[],
    enabled: Boolean(builder || testTarget),
  })

  // Objects' own references can't be a source (objects don't nest).
  const sourceReferences = useMemo(() => references.filter((r) => !isObjectReference(r)), [references])

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ["integration-objects"] })
    void queryClient.invalidateQueries({ queryKey: ["integration-references"] })
    void queryClient.invalidateQueries({ queryKey: ["integrations"] })
  }

  async function handleGenerateRefs(obj: any) {
    const result = await generateIntegrationObjectReferences(obj.id)
    if (!result.ok) {
      setNotice({ tone: "danger", message: `Could not generate references for ${obj.name}: ${result.error}` })
      return
    }
    const { created, updated } = result.data
    if (created + updated === 0) {
      setNotice({ tone: "warning", message: "No references could be generated. Check that the object's tables and references still exist." })
      return
    }
    refresh()
    const parts = [created ? `created ${plural(created, "reference")}` : "", updated ? `refreshed ${plural(updated, "reference")}` : ""].filter(Boolean)
    setNotice({ tone: "success", message: `${obj.name}: ${parts.join(" and ")}. Find them on the References tab, under Objects.` })
  }

  async function handleDelete(obj: any) {
    const result = await deleteIntegrationObject(obj.id)
    if (!result.ok) {
      setNotice({ tone: "danger", message: result.error })
      return
    }
    refresh()
    setNotice({ tone: "success", message: `Deleted ${obj.name}${result.data.deleted_reference_count ? ` and ${plural(result.data.deleted_reference_count, "reference")}` : ""}.` })
  }

  const filteredObjects = useMemo(() => {
    const q = search.toLowerCase()
    return objects.filter((obj: any) => {
      const srcs = (obj.sources ?? []) as any[]
      const matchesSearch = !q
        || String(obj.name ?? "").toLowerCase().includes(q)
        || String(obj.description ?? "").toLowerCase().includes(q)
        || srcs.some((s: any) => String(s.table?.name ?? s.reference?.name ?? s.alias ?? "").toLowerCase().includes(q))
      const sourceKind = srcs.every((s: any) => s.source_type === "table") ? "tables" : "mixed"
      return matchesSearch && (sourceFilter === "all" || sourceFilter === sourceKind)
    })
  }, [objects, search, sourceFilter])

  const sortedObjects = useMemo(() => [...filteredObjects].sort((a: any, b: any) => {
    let cmp = 0
    if (sortBy === "name") cmp = String(a.name ?? "").localeCompare(String(b.name ?? ""))
    else if (sortBy === "sources") cmp = (a.sources?.length ?? 0) - (b.sources?.length ?? 0)
    else cmp = new Date(a.updated_at ?? a.created_at ?? 0).getTime() - new Date(b.updated_at ?? b.created_at ?? 0).getTime()
    return sortDir === "asc" ? cmp : -cmp
  }), [filteredObjects, sortBy, sortDir])

  const sourceName = (s: any) => s.table?.name ?? s.reference?.name ?? (s.source_type === "table" ? "Missing table" : "Missing reference")
  const orderedSources = (obj: any) => [...(obj.sources ?? [])].sort((a: any, b: any) => Number(b.is_primary) - Number(a.is_primary) || a.sort_order - b.sort_order)

  const objectActions = (obj: any) => (
    <>
      {canTest && <Button size="sm" variant="secondary" leadingIcon={<Play />} onClick={() => setTestTarget(obj)}>Test</Button>}
      {canEdit && <IconButton size="sm" label={`Edit ${obj.name}`} icon={<Pencil />} onClick={() => setBuilder(draftFromObject(obj))} />}
      {(canGenerate || canDelete) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="sm" label={`More actions for ${obj.name}`} icon={<MoreHorizontal />} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canGenerate && <DropdownMenuItem icon={<Wand2 />} onSelect={() => void handleGenerateRefs(obj)}>Generate references</DropdownMenuItem>}
            {canGenerate && canDelete && <DropdownMenuSeparator />}
            {canDelete && <DropdownMenuItem danger icon={<Trash2 />} onSelect={() => setDeleteTarget(obj)}>Delete</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )

  return (
    <div className="space-y-3">
      {notice && <InlineNotice tone={notice.tone} message={notice.message} onDismiss={() => setNotice(null)} />}

      <p className="max-w-[72ch] text-ui text-fg-muted">
        Objects join data tables and API references into one queryable entity. Each object has its own reference,
        listed under References → Objects, that workflows, agents, forms and reports can call; Test runs it here.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput value={search} onValueChange={setSearch} placeholder="Search objects" aria-label="Search objects" wrapperClassName="w-full max-w-xs" />
        <Select aria-label="Source types" wrapperClassName="w-auto" value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value as any)}
          options={[{ value: "all", label: "All source types" }, { value: "tables", label: "Tables only" }, { value: "mixed", label: "Mixed sources" }]} />
        <Select aria-label="Sort by" wrapperClassName="w-auto" value={sortBy} onChange={(e) => setSortBy(e.target.value as any)}
          options={[{ value: "updated_at", label: "Sort by updated" }, { value: "name", label: "Sort by name" }, { value: "sources", label: "Sort by sources" }]} />
        <IconButton variant="secondary" label={sortDir === "asc" ? "Ascending (switch to descending)" : "Descending (switch to ascending)"}
          icon={sortDir === "asc" ? <ArrowUp /> : <ArrowDown />} onClick={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))} />
        <div className="ml-auto flex items-center gap-2">
          <SegmentedControl aria-label="View" size="sm" value={viewMode} onValueChange={setViewMode}
            options={[{ value: "cards", icon: <LayoutGrid />, label: "Cards" }, { value: "list", icon: <List />, label: "List" }]} />
          {canEdit && <Button variant="secondary" leadingIcon={<Plus />} onClick={() => setBuilder(draftFromObject(null))}>New object</Button>}
        </div>
      </div>

      {isLoading ? (
        <DataTable label="Objects"><TBody><TableSkeleton columns={4} rows={3} /></TBody></DataTable>
      ) : isError ? (
        <EmptyState size="sm" variant="error" title="Could not load objects" description="Reload the page; if it keeps failing, check that you have the integrations.view permission." />
      ) : sortedObjects.length === 0 ? (
        search || sourceFilter !== "all" ? (
          <EmptyState size="sm" variant="no-results" title="No objects match these filters" action={{ label: "Clear filters", onClick: () => { setSearch(""); setSourceFilter("all") } }} />
        ) : (
          <EmptyState
            icon={Box}
            title="No objects yet"
            description="An object joins data tables and references into one result, for example customers with their orders. Pick a primary source, join others to it on a matching field, and test it before saving."
            action={canEdit ? { label: "New object", onClick: () => setBuilder(draftFromObject(null)) } : undefined}
            secondaryAction={{ label: "How objects work", href: "/docs/integrations/objects" }}
          />
        )
      ) : viewMode === "cards" ? (
        <div className="space-y-3">
          {sortedObjects.map((obj: any) => {
            const srcs = orderedSources(obj)
            return (
              <Card key={obj.id} padding="md" className="flex items-start gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-subtle text-fg-muted" aria-hidden="true">
                  <Box className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-sm font-semibold text-fg">{obj.name}</h3>
                    <span className="num text-xs text-fg-muted">{plural(srcs.length, "source")}</span>
                  </div>
                  {obj.description && <p className="mt-0.5 text-ui text-fg-muted">{obj.description}</p>}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {srcs.map((s: any, i: number) => (
                      <span key={s.id ?? i} className="flex items-center gap-1.5">
                        {i > 0 && <Tag mono>{JOIN_WORD[s.join_type ?? "left"] ?? "LEFT JOIN"}</Tag>}
                        <Tag className="gap-1">
                          {s.source_type === "table" ? <Table className="size-3" aria-hidden="true" /> : <Link2 className="size-3" aria-hidden="true" />}
                          {sourceName(s)} <span className="font-mono text-fg-muted">{s.alias}</span>
                          {s.is_primary && <span className="text-fg-muted">· primary</span>}
                        </Tag>
                        {i > 0 && s.join_on_local && (
                          <span className="font-mono text-xs text-fg-muted">on {s.alias}.{s.join_on_local} = {s.join_to_alias}.{s.join_on_foreign}</span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">{objectActions(obj)}</div>
              </Card>
            )
          })}
        </div>
      ) : (
        <DataTable label="Objects" stickyFirstColumn>
          <THead>
            <tr>
              <TH col="title">Name</TH>
              <TH numeric col="number">Sources</TH>
              <TH col="status">Type</TH>
              <TH col="date">Updated</TH>
              <TH col="actions"><span className="sr-only">Actions</span></TH>
            </tr>
          </THead>
          <TBody>
            {sortedObjects.map((obj: any) => {
              const srcs = obj.sources ?? []
              const updated = obj.updated_at ?? obj.created_at
              return (
                <TR key={obj.id}>
                  <TD className="max-w-0">
                    <p className="truncate font-medium text-fg" title={obj.name}>{obj.name}</p>
                    <p className="truncate text-xs text-fg-muted" title={obj.description || undefined}>{obj.description || "No description"}</p>
                  </TD>
                  <TD numeric>{srcs.length}</TD>
                  <TD className="whitespace-nowrap text-fg-muted">{srcs.every((s: any) => s.source_type === "table") ? "Tables only" : "Mixed"}</TD>
                  <TD className="whitespace-nowrap text-fg-muted"><Tooltip content={formatAbsolute(updated)}><span className="num">{formatRelative(updated)}</span></Tooltip></TD>
                  <TDActions>{objectActions(obj)}</TDActions>
                </TR>
              )
            })}
          </TBody>
        </DataTable>
      )}

      {builder && (
        <ObjectBuilderDialog
          initial={builder}
          tables={tables}
          references={sourceReferences}
          canTest={canTest}
          onClose={() => setBuilder(null)}
          onSaved={(message) => { setBuilder(null); refresh(); setNotice({ tone: "success", message }) }}
        />
      )}

      {testTarget && (
        <ObjectTestDialog object={testTarget} tables={tables} references={references} onClose={() => setTestTarget(null)} />
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}
        title={`Delete “${deleteTarget?.name ?? "this object"}”?`}
        description="Its sources, its own reference and any references generated from it are deleted too. Workflows, forms and agents that call those references stop working."
        confirmLabel="Delete object"
        destructive
        onConfirm={async () => {
          if (!deleteTarget) return
          await handleDelete(deleteTarget)
          setDeleteTarget(null)
        }}
      />
    </div>
  )
}

// ─── Builder (create / edit) ────────────────────────────────────────────

type BuilderStep = "start" | "join" | "columns" | "test"
const BUILDER_STEPS: Array<{ id: BuilderStep; label: string }> = [
  { id: "start", label: "1. Start from" }, { id: "join", label: "2. Join" }, { id: "columns", label: "3. Columns" }, { id: "test", label: "4. Test and save" },
]

/**
 * The stepped object builder (R2): start from a table or reference (with
 * the JSON level its rows come from), join related data written as a
 * sentence, pick and rename columns grouped by source (the shared column
 * picker; flat rows for new objects), then test and save.
 */
function ObjectBuilderDialog({ initial, tables, references, canTest, onClose, onSaved }: {
  initial: DraftObject
  tables: any[]
  references: any[]
  canTest: boolean
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const editing = Boolean(initial.id)
  const [draft, setDraft] = useState<DraftObject>(initial)
  const [step, setStep] = useState<BuilderStep>(editing ? "columns" : "start")
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<any | null>(null)
  const [testing, setTesting] = useState(false)
  // Reference samples (by source key), for the level picker and the fields.
  const [samples, setSamples] = useState<Record<string, { loading?: boolean; data?: unknown; error?: string }>>({})
  const guard = useSubmitGuard()
  const sources = draft.sources

  const issues = useMemo(() => objectSourceIssues(sourcesPayload(sources)), [sources])
  const configIssues = useMemo(() => objectConfigIssues(configPayload(draft), sources.map((s) => ({ alias: s.alias, sourceType: s.sourceType }))), [draft, sources])
  const nameMissing = !draft.name.trim()
  const issuesFor = (index: number, field?: ObjectSourceIssue["field"]) =>
    issues.filter((issue) => issue.index === index && (!field || issue.field === field))
  const listIssues = issues.filter((issue) => issue.index === null)
  const show = attempted

  const fieldsOf = (source: DraftSource | undefined): ObjectField[] => {
    if (!source) return []
    if (source.sourceType === "table") return tableObjectFields(tables.find((t) => t.id === source.tableId)?.columns)
    const sample = samples[source.key]?.data
    if (sample !== undefined) {
      const fromSample = levelFields(sample, draft.levels[source.alias] ?? suggestLevel(sample)).map((f) => ({ key: f.path, label: f.path, type: f.type }))
      if (fromSample.length) return fromSample
    }
    const declared = referenceRowFields(references.find((r) => r.id === source.referenceId)?.outputs)
    if (declared.length) return declared
    // The last test's fields of this source.
    const tested = (testResult?.sources as any[] | undefined)?.find((s) => s.alias === source.alias)?.fields as string[] | undefined
    return (tested ?? []).map((key) => ({ key, label: key, type: "string" }))
  }
  const sourceName = (source: DraftSource) => source.sourceType === "table"
    ? tables.find((t) => t.id === source.tableId)?.name ?? null
    : (() => { const r = references.find((x) => x.id === source.referenceId); return r ? displayReferenceName(r) : null })()

  function setSources(next: (prev: DraftSource[]) => DraftSource[]) {
    setDraft((d) => ({ ...d, sources: next(d.sources) }))
    setTestResult(null)
  }

  /** Pick the source of a card: the alias follows its name until edited by hand; joins get suggested fields. */
  function chooseSource(key: string, type: "table" | "reference", id: string | undefined) {
    setSources((prev) => {
      const src = prev.find((s) => s.key === key)
      if (!src) return prev
      const name = id ? (type === "table" ? tables.find((t) => t.id === id)?.name : displayReferenceName(references.find((r) => r.id === id))) : null
      const autoAlias = !src.aliasEdited && name ? aliasFromName(name, prev.filter((s) => s.key !== key).map((s) => s.alias)) : src.alias
      let next = prev.map((s) => {
        if (s.key === key) return { ...s, sourceType: type, tableId: type === "table" ? id : undefined, referenceId: type === "reference" ? id : undefined, alias: autoAlias, joinOnLocal: undefined }
        if (s.joinToAlias === src.alias) return { ...s, joinToAlias: autoAlias, joinOnForeign: undefined }
        return s
      })
      next = next.map((s) => (s.isPrimary || s.joinOnLocal || s.joinOnForeign ? s : withSuggestedJoin(s, next)))
      return next
    })
    setDraft((d) => ({ ...d, columns: null }))
  }

  function withSuggestedJoin(s: DraftSource, list: DraftSource[]): DraftSource {
    const target = list.find((x) => x.alias === s.joinToAlias)
    const suggestion = target ? suggestJoinFields(fieldsOf(s), fieldsOf(target), target.alias, s.alias) : null
    return suggestion ? { ...s, joinOnLocal: suggestion.local, joinOnForeign: suggestion.foreign } : s
  }

  function addSource(type: "table" | "reference") {
    setSources((prev) => {
      const isPrimary = prev.length === 0
      const alias = aliasFromName(type === "table" ? "table" : "reference", prev.map((s) => s.alias))
      return [...prev, {
        key: globalThis.crypto.randomUUID(), sourceType: type, alias, isPrimary,
        joinType: isPrimary ? undefined : "left",
        joinToAlias: isPrimary ? undefined : prev.find((s) => s.isPrimary)?.alias,
      }]
    })
  }

  function removeSource(key: string) {
    setSources((prev) => {
      const removed = prev.find((s) => s.key === key)
      let next = prev.filter((s) => s.key !== key)
      if (removed?.isPrimary && next.length) next = [{ ...next[0], isPrimary: true, joinType: undefined, joinToAlias: undefined, joinOnLocal: undefined, joinOnForeign: undefined }, ...next.slice(1)]
      return next.map((s) => (s.joinToAlias && s.joinToAlias === removed?.alias ? { ...s, joinToAlias: undefined, joinOnForeign: undefined } : s))
    })
    setDraft((d) => ({ ...d, columns: d.columns?.filter((c) => c.group !== sources.find((s) => s.key === key)?.alias) ?? null }))
  }

  function updateSource(key: string, patch: Partial<DraftSource>) {
    setSources((prev) => {
      const before = prev.find((s) => s.key === key)
      return prev.map((s) => {
        if (s.key === key) {
          const next = { ...s, ...patch }
          if ("joinToAlias" in patch && patch.joinToAlias !== s.joinToAlias) { next.joinOnForeign = undefined; return withSuggestedJoin({ ...next, joinOnLocal: undefined }, prev) }
          return next
        }
        if (patch.alias !== undefined && before && s.joinToAlias === before.alias) return { ...s, joinToAlias: patch.alias }
        return s
      })
    })
    if (patch.alias !== undefined) {
      const old = sources.find((s) => s.key === key)?.alias
      setDraft((d) => ({
        ...d,
        columns: d.columns?.map((c) => (c.group === old ? { ...c, group: patch.alias } : c)) ?? null,
        levels: old && old in d.levels ? Object.fromEntries(Object.entries(d.levels).map(([a, v]) => [a === old ? patch.alias! : a, v])) : d.levels,
      }))
    }
  }

  async function loadSample(src: DraftSource) {
    if (!src.referenceId) return
    setSamples((s) => ({ ...s, [src.key]: { loading: true } }))
    try {
      const resp = await fetch("/api/integrations/test-reference", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reference_id: src.referenceId, inputs: {} }) })
      const json = await resp.json()
      if (!resp.ok || json.error) throw new Error(json.error ?? `Failed (${resp.status})`)
      setSamples((s) => ({ ...s, [src.key]: { data: json.data } }))
      if (!draft.levels[src.alias]) {
        const level = suggestLevel(json.data)
        if (level) setDraft((d) => ({ ...d, levels: { ...d.levels, [src.alias]: level } }))
      }
    } catch (e: any) {
      setSamples((s) => ({ ...s, [src.key]: { error: e?.message ?? "The test call failed" } }))
    }
  }

  const fieldGroups: ColumnGroup[] = sources.map((s) => ({ id: s.alias, label: `${s.alias}${sourceName(s) ? ` · ${sourceName(s)}` : ""}`, fields: fieldsOf(s).map((f) => ({ path: f.key, type: f.type, label: f.label && f.label !== f.key ? `${f.key} (${f.label})` : f.key })) }))
  const fieldsByAlias = new Map(sources.map((s) => [s.alias, fieldsOf(s)]))
  const defaultCols: PickedColumn[] = defaultObjectColumns(sourcesPayload(sources) as any, fieldsByAlias).map((c) => ({ group: c.alias, path: c.field, name: c.name, ...(c.type ? { type: c.type } : {}) }))
  const picked = draft.columns ?? defaultCols
  const switchedShape = editing && initial.shape !== draft.shape

  function payload() {
    return {
      name: draft.name.trim(), description: draft.description.trim() || null, sources: sourcesPayload(sources) as any,
      ...configPayload(draft),
    }
  }

  async function runTest() {
    setAttempted(true)
    if (issues.length || configIssues.length) return
    setTesting(true)
    setError(null)
    const { name: _n, description: _d, ...rest } = payload()
    const result = await testIntegrationObject({ objectId: draft.id, ...rest, inputs: { limit: 20 } })
    setTesting(false)
    if (!result.ok) { setError(result.error); setTestResult(null); return }
    setTestResult(result.data)
  }

  async function save() {
    await guard.run(async () => {
      setAttempted(true)
      if (nameMissing || issues.length || configIssues.length) { setStep(nameMissing || issues.some((i) => i.index === 0 || i.index === null) ? "start" : issues.length ? "join" : "columns"); return }
      setError(null)
      const body = payload()
      const result = draft.id ? await updateIntegrationObject(draft.id, body) : await createIntegrationObject(body)
      if (!result.ok) { setError(result.error); return }
      onSaved(draft.id
        ? ((result.data as any).changed ? `Saved ${body.name}.` : `No changes to ${body.name}.`)
        : `Created ${body.name}. Call it from workflows, forms and reports as the reference “${body.name}” (References → Objects).`)
    })
  }

  const primary = sources.find((s) => s.isPrimary)
  const joined = sources.filter((s) => !s.isPrimary)
  const order = BUILDER_STEPS.map((s) => s.id)

  const sourcePicker = (src: DraftSource, label: string) => {
    const isRef = src.sourceType === "reference"
    const index = sources.indexOf(src)
    return (
      <div className="grid gap-2 sm:grid-cols-[8rem_1fr]">
        <Select size="sm" aria-label={`${label}: kind`} value={src.sourceType} onChange={(e) => chooseSource(src.key, e.target.value as "table" | "reference", undefined)}
          options={[{ value: "table", label: "Data table" }, { value: "reference", label: "Reference" }]} />
        <div>
          <Select size="sm" aria-label={label} value={isRef ? src.referenceId ?? "" : src.tableId ?? ""}
            onChange={(e) => chooseSource(src.key, src.sourceType, e.target.value || undefined)}
            placeholder={isRef ? (references.length ? "Choose a reference…" : "No references yet") : (tables.length ? "Choose a data table…" : "No data tables yet")}>
            {isRef
              ? references.map((r) => <option key={r.id} value={r.id}>{displayReferenceName(r)}{r.integration ? ` (${r.integration.name})` : ""}</option>)
              : tables.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
          {show && issuesFor(index, "source")[0] && <p role="alert" className="mt-1 text-xs text-danger">{issuesFor(index, "source")[0].message}</p>}
        </div>
      </div>
    )
  }

  const levelBlock = (src: DraftSource) => {
    if (src.sourceType !== "reference" || !src.referenceId) return null
    const ref = references.find((r) => r.id === src.referenceId)
    if (customKindOf(ref) === "list") return <p className="text-xs text-fg-muted">Rows: all of them (the reference returns a list at its chosen level).</p>
    const sample = samples[src.key]
    return (
      <div className="space-y-1.5 rounded-md border border-border-subtle bg-panel p-2" data-object-level={src.alias}>
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-fg">Rows from <code className="font-mono">{draft.levels[src.alias] || "automatic"}</code></p>
          <Button size="sm" variant="secondary" loading={sample?.loading} onClick={() => void loadSample(src)}>{sample?.data !== undefined ? "Reload sample" : "Load a sample to pick the level"}</Button>
          <Input size="sm" wrapperClassName="w-48" className="font-mono" aria-label={`Level of ${src.alias}`} placeholder="or type it, e.g. data.items" value={draft.levels[src.alias] ?? ""}
            onChange={(e) => { const v = e.target.value.replace(/[^A-Za-z0-9_.[\]$@-]/g, ""); setDraft((d) => { const levels = { ...d.levels }; if (v) levels[src.alias] = v; else delete levels[src.alias]; return { ...d, levels } }) }} />
        </div>
        {sample?.error && <p className="text-xs text-danger">{sample.error}</p>}
        {sample?.data !== undefined && (
          <LevelPicker sample={sample.data} value={draft.levels[src.alias] ?? ""} objects={false} label="Which list holds the rows?"
            onChange={(p) => setDraft((d) => { const levels = { ...d.levels }; if (p) levels[src.alias] = p; else delete levels[src.alias]; return { ...d, levels, columns: null } })} />
        )}
      </div>
    )
  }

  return (
    <UIDialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent size="wide" title={editing ? `Edit “${initial.name}”` : "New object"}
        description="Start from a table or reference, join related data to it, pick the columns, then test it.">
        <DialogBody className="space-y-4">
          <nav aria-label="Steps" className="flex flex-wrap gap-1">
            {BUILDER_STEPS.map((s) => (
              <button key={s.id} type="button" onClick={() => setStep(s.id)} aria-current={step === s.id ? "step" : undefined}
                className={cn("rounded-full px-2.5 py-0.5 text-xs", step === s.id ? "bg-primary-wash font-medium text-primary-text" : "text-fg-muted hover:text-fg")} data-builder-step={s.id}>{s.label}</button>
            ))}
          </nav>
          {error && <InlineNotice tone="danger" title={editing ? "The object was not saved" : "The object was not created"} message={error} onDismiss={() => setError(null)} />}

          {step === "start" && (
            <section className="max-w-[80rem] space-y-3" aria-label="Start from">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Name" required error={show && nameMissing ? "Give the object a name" : undefined}>
                  <Input value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="e.g. Customer orders" maxLength={160} />
                </Field>
                <Field label="Description" optional>
                  <Input value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} placeholder="What this object represents" />
                </Field>
              </div>
              <div className="space-y-2 rounded-lg border border-primary bg-primary-wash p-3">
                <p className="text-ui font-medium text-fg">Start from: the rows you want</p>
                {primary ? (
                  <>
                    {sourcePicker(primary, "Start from")}
                    {levelBlock(primary)}
                  </>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" leadingIcon={<Table />} onClick={() => addSource("table")}>A data table</Button>
                    <Button size="sm" variant="secondary" leadingIcon={<Link2 />} onClick={() => addSource("reference")}>A reference</Button>
                    {tables.length === 0 && references.length === 0 && <p className="w-full text-xs text-fg-muted">There are no data tables or references in this workspace yet: create one under Data or Integrations first.</p>}
                  </div>
                )}
              </div>
              {show && listIssues.map((issue) => <p key={issue.message} className="text-xs text-danger" role="alert">{issue.message}</p>)}
            </section>
          )}

          {step === "join" && (
            <section className="space-y-2" aria-label="Join">
              <p className="text-xs text-fg-muted">Add related data: each joined source adds its matching rows.</p>
              {/* Wide: the joins side by side. */}
              <div className="grid items-start gap-2 2xl:grid-cols-2">
              {joined.map((src) => {
                const index = sources.indexOf(src)
                const above = sources.slice(0, index)
                const target = sources.find((s) => s.alias === src.joinToAlias)
                const err = (field: ObjectSourceIssue["field"]) => (show ? issuesFor(index, field)[0]?.message : undefined)
                const joinType = src.joinType ?? "left"
                const keepLabel = `Keep ${target?.alias ?? "rows above"} without a match`
                return (
                  <div key={src.key} className="space-y-2 rounded-lg border border-border bg-subtle p-3" data-object-join={src.alias}>
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">{sourcePicker(src, `Joined source ${index}`)}</div>
                      <IconButton size="sm" variant="danger-ghost" label={`Remove ${src.alias || "source"}`} icon={<X />} onClick={() => removeSource(src.key)} />
                    </div>
                    {levelBlock(src)}
                    {joinType !== "cross" ? (
                      <div className="flex flex-wrap items-end gap-1.5 text-ui" data-join-sentence>
                        <span className="pb-2 font-medium">{src.alias || "This source"}</span><span className="pb-2 text-fg-muted">where</span>
                        <div className="w-56"><JoinFieldPicker label="its field" value={src.joinOnLocal} fields={fieldsOf(src)} freeText={src.sourceType === "reference"} error={err("joinOnLocal")} onChange={(value) => updateSource(src.key, { joinOnLocal: value })} /></div>
                        <span className="pb-2 text-fg-muted">matches</span>
                        <div className="w-48">
                          <Field label="source" error={err("joinToAlias")}>
                            <Select size="sm" value={src.joinToAlias ?? ""} onChange={(e) => updateSource(src.key, { joinToAlias: e.target.value || undefined })} placeholder="Choose…">
                              {above.map((s) => <option key={s.key} value={s.alias}>{s.alias}</option>)}
                            </Select>
                          </Field>
                        </div>
                        <span className="pb-2 font-mono text-fg-muted">.</span>
                        <div className="w-56"><JoinFieldPicker label="field" value={src.joinOnForeign} fields={fieldsOf(target)} freeText={target?.sourceType === "reference"} disabledHint={!target ? "Choose the source first" : undefined} error={err("joinOnForeign")} onChange={(value) => updateSource(src.key, { joinOnForeign: value })} /></div>
                      </div>
                    ) : <p className="text-xs text-fg-muted">Every combination of rows (cross join).</p>}
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      {(joinType === "left" || joinType === "inner") && (
                        <label className="flex items-center gap-1.5"><input type="checkbox" checked={joinType === "left"} onChange={(e) => updateSource(src.key, { joinType: e.target.checked ? "left" : "inner" })} /> {keepLabel}</label>
                      )}
                      <details>
                        <summary className="cursor-pointer text-fg-muted">Other join types and the alias</summary>
                        <div className="mt-1 flex flex-wrap gap-2">
                          <Select size="sm" wrapperClassName="w-72" aria-label="Join type" value={joinType} onChange={(e) => updateSource(src.key, { joinType: e.target.value as ObjectJoinType })} options={JOIN_OPTIONS} />
                          <Field label="Alias" error={err("alias")}>
                            <Input size="sm" value={src.alias} onChange={(e) => updateSource(src.key, { alias: e.target.value.replace(/\s+/g, "_"), aliasEdited: true })} className="font-mono" maxLength={OBJECT_LIMITS.aliasMax} />
                          </Field>
                        </div>
                      </details>
                    </div>
                    {src.joinToAlias && src.joinOnLocal && src.joinOnForeign && joinType !== "cross" && (
                      <p className="font-mono text-2xs text-fg-muted">{JOIN_WORD[joinType]} {src.alias} ON {src.alias}.{src.joinOnLocal} = {src.joinToAlias}.{src.joinOnForeign}</p>
                    )}
                  </div>
                )
              })}
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="secondary" leadingIcon={<Table />} onClick={() => addSource("table")} disabled={!primary || sources.length >= OBJECT_LIMITS.maxSources}>Add a table</Button>
                <Button size="sm" variant="secondary" leadingIcon={<Link2 />} onClick={() => addSource("reference")} disabled={!primary || sources.length >= OBJECT_LIMITS.maxSources}>Add a reference</Button>
              </div>
              {!joined.length && <p className="text-xs text-fg-muted">No joins: the object returns the rows of {primary?.alias ?? "its source"} alone.</p>}
            </section>
          )}

          {step === "columns" && (
            <section className="space-y-3" aria-label="Columns">
              <SegmentedControl size="sm" aria-label="Row shape" value={draft.shape} onValueChange={(v) => setDraft((d) => ({ ...d, shape: v }))}
                options={[{ value: "flat", text: "One column each (flat rows)" }, { value: "nested", text: "Keep sources separate (nested rows)" }]} />
              {switchedShape && (
                <InlineNotice tone="warning" title="This changes what callers read"
                  message={draft.shape === "flat"
                    ? "Workflows, forms and reports that read first.<source>.<field> must change to first.<column>. Check Usage on the References tab before saving."
                    : "Callers that read first.<column> must change to first.<source>.<field>. Check Usage on the References tab before saving."} />
              )}
              {draft.shape === "flat" ? (
                <>
                  <p className="text-xs text-fg-muted">Rows come back with one key per column{draft.columns ? "" : " — every field, the join fields once, until you change them"}.</p>
                  <ColumnPicker groups={fieldGroups} value={picked} max={OBJECT_COLUMN_LIMIT} freeText
                    onChange={(list) => setDraft((d) => ({ ...d, columns: list }))} emptyText="Pick the sources first (references: load a sample or test)." />
                  {draft.columns && <Button size="sm" variant="ghost" onClick={() => setDraft((d) => ({ ...d, columns: null }))}>Reset to every field</Button>}
                  {show && configIssues.map((i) => <p key={i.message} role="alert" className="text-xs text-danger">{i.message}</p>)}
                </>
              ) : (
                <p className="text-xs text-fg-muted">Rows come back nested by source: <code className="font-mono">{"{ "}{sources.map((s) => `${s.alias}: {…}`).join(", ")}{" }"}</code>, with every field of each.</p>
              )}
            </section>
          )}

          {step === "test" && (
            <section aria-label="Test result" className="space-y-2">
              {!testResult && <p className="text-xs text-fg-muted">Test runs the object as it is now (20 rows, read only). Reference sources make real calls.</p>}
              {show && [...issues, ...configIssues].slice(0, 3).map((i) => <p key={i.message} role="alert" className="text-xs text-danger">{i.message}</p>)}
              {testResult && <ObjectTestResult result={testResult} />}
            </section>
          )}
        </DialogBody>
        <DialogFooter>
          {canTest && step === "test" && (
            <Button variant="secondary" className="mr-auto" leadingIcon={<Play />} loading={testing} onClick={() => void runTest()} disabled={sources.length === 0}>
              {testResult ? "Test again" : "Test"}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          {step !== "start" && <Button variant="secondary" onClick={() => setStep(order[order.indexOf(step) - 1])}>Back</Button>}
          {step !== "test" && <Button variant="secondary" onClick={() => setStep(order[order.indexOf(step) + 1])} disabled={step === "start" && !primary}>Next</Button>}
          <Button onClick={() => void save()} loading={guard.pending}>{editing ? "Save changes" : "Create object"}</Button>
        </DialogFooter>
      </DialogContent>
    </UIDialog>
  )
}

/** A join field: a select of the source's fields (tables), or free text with suggestions (references). */
function JoinFieldPicker({ label, value, fields, freeText, disabledHint, error, onChange }: {
  label: string
  value?: string
  fields: ObjectField[]
  freeText: boolean
  disabledHint?: string
  error?: string
  onChange: (value: string | undefined) => void
}) {
  const [listId] = useState(() => `object-fields-${globalThis.crypto.randomUUID()}`)
  if (freeText) {
    return (
      <div>
        <Field label={label} error={error} description={!error ? (fields.length ? "Pick a suggestion or type a field path" : "Type the field name in the reference's rows") : undefined}>
          <Input size="sm" value={value ?? ""} list={listId} onChange={(e) => onChange(e.target.value.trim() || undefined)} className="font-mono" placeholder="e.g. customer_id" />
        </Field>
        <datalist id={listId}>{fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</datalist>
      </div>
    )
  }
  return (
    <Field label={label} error={error ?? disabledHint}>
      <Select size="sm" value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)} placeholder="Choose a field…" disabled={Boolean(disabledHint)}>
        {value && !fields.some((f) => f.key === value) && <option value={value}>{value} (not in the table)</option>}
        {fields.map((f) => <option key={f.key} value={f.key}>{fieldLabel(f)}</option>)}
      </Select>
    </Field>
  )
}

// ─── Test a saved object ────────────────────────────────────────────────

function ObjectTestDialog({ object, tables, references, onClose }: { object: any; tables: any[]; references: any[]; onClose: () => void }) {
  const srcs = useMemo(() => [...(object.sources ?? [])].sort((a: any, b: any) => Number(b.is_primary) - Number(a.is_primary) || a.sort_order - b.sort_order), [object])
  const primary = srcs[0]
  const primaryFields: ObjectField[] = primary?.source_type === "table"
    ? tableObjectFields(tables.find((t) => t.id === primary.table_id)?.columns)
    : referenceObjectFields(references.find((r) => r.id === primary?.reference_id)?.outputs)
  const refSources = srcs.filter((s: any) => s.source_type === "reference")
  const [limit, setLimit] = useState(String(OBJECT_LIMITS.defaultLimit))
  const [offset, setOffset] = useState("0")
  const [filterColumn, setFilterColumn] = useState("")
  const [filterValue, setFilterValue] = useState("")
  const [refInputs, setRefInputs] = useState<Record<string, Record<string, string>>>({})
  const [result, setResult] = useState<any | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)

  async function run() {
    setRunning(true)
    setError(null)
    const inputs: Record<string, unknown> = { limit, offset }
    if (filterColumn && filterValue !== "") { inputs.filter_column = filterColumn; inputs.filter_value = filterValue }
    for (const [alias, values] of Object.entries(refInputs)) inputs[alias] = values
    const response = await testIntegrationObject({ objectId: object.id, inputs })
    setRunning(false)
    if (!response.ok) { setError(response.error); setResult(null); return }
    setResult(response.data)
  }

  return (
    <UIDialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent size="wide" title={`Test “${object.name}”`} description="Runs the object as its reference does in a workflow: reads the primary rows, then joins each source. Reference sources make real calls (shown in their call logs).">
        <DialogBody className="space-y-4">
          <div className="grid max-w-[72rem] gap-3 sm:grid-cols-4">
            <Field label="Rows (limit)" description={`At most ${OBJECT_LIMITS.maxLimit}`}>
              <Input size="sm" type="number" min={1} max={OBJECT_LIMITS.maxLimit} value={limit} onChange={(e) => setLimit(e.target.value)} className="num" />
            </Field>
            <Field label="Skip (offset)">
              <Input size="sm" type="number" min={0} value={offset} onChange={(e) => setOffset(e.target.value)} className="num" />
            </Field>
            <Field label={`Filter ${primary?.alias ?? "primary"} by`} optional>
              <Select size="sm" value={filterColumn} onChange={(e) => setFilterColumn(e.target.value)} placeholder="No filter">
                {primaryFields.map((f) => <option key={f.key} value={f.key}>{fieldLabel(f)}</option>)}
              </Select>
            </Field>
            <Field label="Equal to" optional>
              <Input size="sm" value={filterValue} onChange={(e) => setFilterValue(e.target.value)} disabled={!filterColumn} placeholder={filterColumn ? "Value" : "Choose a field first"} />
            </Field>
          </div>
          {refSources.map((s: any) => {
            const ref = references.find((r) => r.id === s.reference_id)
            const inputs = ((ref?.inputs as any[]) ?? []).filter((i) => i?.name)
            if (!inputs.length) return null
            return (
              <fieldset key={s.id ?? s.alias} className="space-y-2 rounded-md border border-border p-3">
                <legend className="px-1 text-xs font-medium text-fg">Inputs for <span className="font-mono">{s.alias}</span> ({ref?.name})</legend>
                <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                  {inputs.map((input: any) => (
                    <Field key={input.name} label={<code className="font-mono">{input.name}</code>} optional={!input.required}>
                      <Input size="sm" className="font-mono" value={refInputs[s.alias]?.[input.name] ?? ""} placeholder={input.default_value || input.name}
                        onChange={(e) => setRefInputs((prev) => ({ ...prev, [s.alias]: { ...(prev[s.alias] ?? {}), [input.name]: e.target.value } }))} />
                    </Field>
                  ))}
                </div>
              </fieldset>
            )
          })}
          {error && <InlineNotice tone="danger" title="The test could not run" message={error} onDismiss={() => setError(null)} />}
          {result ? <ObjectTestResult result={result} /> : !error && (
            <p className="text-ui text-fg-muted">Run the test to see the joined rows, how many rows each source gave and how long it took.</p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Close</Button>
          <Button onClick={() => void run()} loading={running} leadingIcon={<Play />}>{result ? "Run again" : "Run test"}</Button>
        </DialogFooter>
      </DialogContent>
    </UIDialog>
  )
}

// ─── Test result ────────────────────────────────────────────────────────

const SHOWN_ROWS = 100

export function ObjectTestResult({ result }: { result: any }) {
  const sources = (result?.sources ?? []) as any[]
  const rows = (result?.rows ?? []) as any[]
  const errors = (result?.errors ?? []) as Array<{ alias: string; message: string }>
  const warnings = (result?.warnings ?? []) as string[]
  const flat = rows.length > 0 && sources.length > 0 && !sources.some((s) => rows[0] && typeof rows[0] === "object" && s.alias in rows[0] && (rows[0][s.alias] === null || typeof rows[0][s.alias] === "object"))
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={errors.length ? "danger" : "success"} dot>{errors.length ? plural(errors.length, "error") : "Ran"}</Badge>
        <span className="num text-ui text-fg">{plural(result?.count ?? rows.length, "row")}</span>
        <span className="num text-ui text-fg-muted">in {result?.timing?.total_ms ?? 0} ms</span>
        {result?.truncated && <Badge tone="warning">Truncated</Badge>}
      </div>
      <ul className="flex flex-wrap gap-1.5" aria-label="Sources">
        {sources.map((s) => (
          <li key={s.alias}>
            <Tag className={cn("gap-1", s.error && "text-danger")}>
              {s.source_type === "table" ? <Table className="size-3" aria-hidden="true" /> : <Link2 className="size-3" aria-hidden="true" />}
              <span className="font-mono">{s.alias}</span>
              {s.name && <span className="text-fg-muted">{s.name}</span>}
              <span className="num text-fg-muted">· {plural(s.rows, "row")} · {s.ms} ms</span>
            </Tag>
          </li>
        ))}
      </ul>
      {errors.map((e) => <InlineNotice key={e.alias} tone="danger" title={`Source “${e.alias}” failed`} message={e.message} />)}
      {warnings.length > 0 && <InlineNotice tone="warning" title="Partial result" message={<ul className="list-disc pl-4">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>} />}
      <ResultView value={rows} title="Rows" maxRows={SHOWN_ROWS} data-testid="object-test-rows"
        emptyText={errors.length ? "No rows: fix the failing source and test again." : "No rows. The primary source is empty, the filter matched nothing, or an inner join had no matches."} />
      <p className="flex items-center gap-1 text-xs text-fg-muted">
        <ArrowUpRight className="size-3" aria-hidden="true" />
        In a workflow the object&apos;s reference returns <code className="font-mono">rows</code>, <code className="font-mono">count</code> and <code className="font-mono">first</code> (the first row){flat ? <>, one key per column (<code className="font-mono">first.name</code>)</> : <>, nested by source (<code className="font-mono">first.{sources[0]?.alias ?? "alias"}.field</code>)</>}.
      </p>
    </div>
  )
}
