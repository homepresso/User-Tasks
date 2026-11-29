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
  ArrowDown, ArrowUp, ArrowUpRight, Box, Braces, LayoutGrid, Link2, List, MoreHorizontal, Pencil, Play, Plus, Star, Table, Trash2, Wand2, X,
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
import { JsonViewer } from "@/components/integrations/json-viewer"
import {
  createIntegrationObject, deleteIntegrationObject, generateIntegrationObjectReferences, testIntegrationObject, updateIntegrationObject,
} from "@/app/actions/integration-objects"
import {
  OBJECT_JOIN_LABELS, OBJECT_LIMITS, isObjectReference, objectSourceIssues, referenceObjectFields, tableObjectFields,
  type ObjectField, type ObjectJoinType, type ObjectSourceIssue,
} from "@/lib/objects/model"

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
}

interface DraftObject {
  id: string | null
  name: string
  description: string
  sources: DraftSource[]
}

const JOIN_OPTIONS = (["left", "inner", "right", "full", "cross"] as const).map((value) => ({ value, label: OBJECT_JOIN_LABELS[value] }))
const JOIN_WORD: Record<string, string> = { left: "LEFT JOIN", inner: "INNER JOIN", right: "RIGHT JOIN", full: "FULL JOIN", cross: "CROSS JOIN" }

function draftFromObject(obj: any | null): DraftObject {
  if (!obj) return { id: null, name: "", description: "", sources: [] }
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
    })),
  }
}

/** What the actions take (no builder-only keys). */
function sourcesPayload(sources: DraftSource[]) {
  return sources.map(({ key: _key, ...source }) => ({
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
    setNotice({ tone: "success", message: `${obj.name}: ${parts.join(" and ")}. Find them on the References tab under “__objects__”.` })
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
        Objects join data tables and API references into one queryable entity. Each object has its own reference
        (<span className="font-mono text-xs">Object: name</span>) that workflows, agents, forms and reports can call; Test runs it here.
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
  const [attempted, setAttempted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<any | null>(null)
  const [testing, setTesting] = useState(false)
  const guard = useSubmitGuard()
  const sources = draft.sources

  const issues = useMemo(() => objectSourceIssues(sourcesPayload(sources)), [sources])
  const nameMissing = !draft.name.trim()
  const issuesFor = (index: number, field?: ObjectSourceIssue["field"]) =>
    issues.filter((issue) => issue.index === index && (!field || issue.field === field))
  const listIssues = issues.filter((issue) => issue.index === null)
  const show = attempted

  const fieldsOf = (source: DraftSource | undefined): ObjectField[] => {
    if (!source) return []
    if (source.sourceType === "table") return tableObjectFields(tables.find((t) => t.id === source.tableId)?.columns)
    return referenceObjectFields(references.find((r) => r.id === source.referenceId)?.outputs)
  }
  const sourceTitle = (source: DraftSource) => source.sourceType === "table"
    ? tables.find((t) => t.id === source.tableId)?.name ?? "Choose a table"
    : references.find((r) => r.id === source.referenceId)?.name ?? "Choose a reference"

  function setSources(next: (prev: DraftSource[]) => DraftSource[]) {
    setDraft((d) => ({ ...d, sources: next(d.sources) }))
    setTestResult(null)
  }

  function addSource(type: "table" | "reference") {
    setSources((prev) => {
      const prefix = type === "table" ? "t" : "r"
      let n = prev.filter((s) => s.sourceType === type).length + 1
      while (prev.some((s) => s.alias === `${prefix}${n}`)) n++
      const isPrimary = prev.length === 0
      return [...prev, {
        key: globalThis.crypto.randomUUID(),
        sourceType: type,
        alias: `${prefix}${n}`,
        isPrimary,
        joinType: isPrimary ? undefined : "left",
        // A new joined source joins to the primary until changed.
        joinToAlias: isPrimary ? undefined : prev.find((s) => s.isPrimary)?.alias,
      }]
    })
  }

  function removeSource(key: string) {
    setSources((prev) => {
      const removed = prev.find((s) => s.key === key)
      let next = prev.filter((s) => s.key !== key)
      if (removed?.isPrimary && next.length) next = [{ ...next[0], isPrimary: true, joinType: undefined, joinToAlias: undefined, joinOnLocal: undefined, joinOnForeign: undefined }, ...next.slice(1)]
      // Joins to the removed source must be re-pointed.
      return next.map((s) => (s.joinToAlias && s.joinToAlias === removed?.alias ? { ...s, joinToAlias: undefined, joinOnForeign: undefined } : s))
    })
  }

  function makePrimary(key: string) {
    setSources((prev) => {
      const chosen = prev.find((s) => s.key === key)
      if (!chosen || chosen.isPrimary) return prev
      // The old primary now joins to the chosen source — on the same fields when they were joined directly.
      const rest = prev.filter((s) => s.key !== key).map((s) => {
        if (!s.isPrimary) return s
        const direct = chosen.joinToAlias === s.alias
        return { ...s, isPrimary: false, joinType: "left" as const, joinToAlias: chosen.alias, joinOnLocal: direct ? chosen.joinOnForeign : undefined, joinOnForeign: direct ? chosen.joinOnLocal : undefined }
      })
      return [{ ...chosen, isPrimary: true, joinType: undefined, joinToAlias: undefined, joinOnLocal: undefined, joinOnForeign: undefined }, ...rest]
    })
  }

  function updateSource(key: string, patch: Partial<DraftSource>) {
    setSources((prev) => {
      const before = prev.find((s) => s.key === key)
      return prev.map((s) => {
        if (s.key === key) {
          const next = { ...s, ...patch }
          // A different table / reference has different fields.
          if (("tableId" in patch && patch.tableId !== s.tableId) || ("referenceId" in patch && patch.referenceId !== s.referenceId)) next.joinOnLocal = undefined
          if ("joinToAlias" in patch && patch.joinToAlias !== s.joinToAlias) next.joinOnForeign = undefined
          return next
        }
        // Renaming an alias keeps the joins that point at it.
        if (patch.alias !== undefined && before && s.joinToAlias === before.alias) return { ...s, joinToAlias: patch.alias }
        // Fields of the source this one joins to changed.
        if (before && s.joinToAlias === before.alias && (("tableId" in patch && patch.tableId !== before.tableId) || ("referenceId" in patch && patch.referenceId !== before.referenceId))) return { ...s, joinOnForeign: undefined }
        return s
      })
    })
  }

  async function runTest() {
    setAttempted(true)
    if (issues.length) return
    setTesting(true)
    setError(null)
    const result = await testIntegrationObject({ objectId: draft.id, sources: sourcesPayload(sources) as any, inputs: { limit: 20 } })
    setTesting(false)
    if (!result.ok) { setError(result.error); setTestResult(null); return }
    setTestResult(result.data)
  }

  async function save() {
    await guard.run(async () => {
      setAttempted(true)
      if (nameMissing || issues.length) return
      setError(null)
      const payload = { name: draft.name.trim(), description: draft.description.trim() || null, sources: sourcesPayload(sources) as any }
      const result = draft.id ? await updateIntegrationObject(draft.id, payload) : await createIntegrationObject(payload)
      if (!result.ok) { setError(result.error); return }
      onSaved(draft.id
        ? ((result.data as any).changed ? `Saved ${payload.name}.` : `No changes to ${payload.name}.`)
        : `Created ${payload.name}. Call it from workflows as the reference “Object: ${payload.name}”.`)
    })
  }

  return (
    <UIDialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        size="xl"
        title={editing ? `Edit “${initial.name}”` : "New object"}
        description="Pick a primary source, then join other tables or references to it by matching a field of each. Test runs the object with the current sources before you save."
      >
        <DialogBody className="space-y-4">
          {error && <InlineNotice tone="danger" title={editing ? "The object was not saved" : "The object was not created"} message={error} onDismiss={() => setError(null)} />}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" required error={show && nameMissing ? "Give the object a name" : undefined}>
              <Input value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="e.g. Customer orders" maxLength={160} />
            </Field>
            <Field label="Description" optional>
              <Input value={draft.description} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} placeholder="What this object represents" />
            </Field>
          </div>

          <section aria-labelledby="object-sources-heading" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 id="object-sources-heading" className="text-ui font-medium text-fg">Sources</h3>
                <p className="text-xs text-fg-muted">The primary source decides the rows; each joined source adds its matching rows under its alias.</p>
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="secondary" leadingIcon={<Table />} onClick={() => addSource("table")} disabled={sources.length >= OBJECT_LIMITS.maxSources}>Add table</Button>
                <Button size="sm" variant="secondary" leadingIcon={<Link2 />} onClick={() => addSource("reference")} disabled={sources.length >= OBJECT_LIMITS.maxSources}>Add reference</Button>
              </div>
            </div>

            {sources.length === 0 ? (
              <div className={cn("rounded-lg border border-dashed p-6 text-center text-ui text-fg-muted", show ? "border-danger" : "border-border")}>
                <p className="font-medium text-fg">No sources yet</p>
                <p className="mt-1">Start with the table or reference whose rows you want, for example <em>Customers</em>. Then add a second source to join, such as <em>Orders</em>.</p>
                {tables.length === 0 && references.length === 0 && <p className="mt-2 text-xs">There are no data tables or references in this workspace yet: create one under Data or Integrations first.</p>}
              </div>
            ) : (
              <ol className="space-y-2">
                {sources.map((src, index) => {
                  const localFields = fieldsOf(src)
                  const above = sources.slice(0, index)
                  const target = sources.find((s) => s.alias === src.joinToAlias)
                  const targetFields = fieldsOf(target)
                  const err = (field: ObjectSourceIssue["field"]) => (show ? issuesFor(index, field)[0]?.message : undefined)
                  const pickerError = err("source")
                  const isRef = src.sourceType === "reference"
                  return (
                    <li key={src.key} className={cn("space-y-3 rounded-lg border p-3", src.isPrimary ? "border-primary bg-primary-wash" : "border-border bg-subtle")}>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={src.isPrimary ? "brand" : "neutral"}>{src.isPrimary ? "Primary" : `Join ${index}`}</Badge>
                        <span className="flex items-center gap-1 text-xs font-medium text-fg">
                          {isRef ? <Link2 className="size-3.5" aria-hidden="true" /> : <Table className="size-3.5" aria-hidden="true" />}
                          {isRef ? "Reference" : "Data table"}
                        </span>
                        <div className="flex-1" />
                        {!src.isPrimary && <Button size="sm" variant="ghost" leadingIcon={<Star />} onClick={() => makePrimary(src.key)}>Make primary</Button>}
                        <IconButton size="sm" variant="danger-ghost" label={`Remove ${src.alias || "source"}`} icon={<X />} onClick={() => removeSource(src.key)} />
                      </div>
                      <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
                        <Field label={isRef ? "Reference" : "Data table"} error={pickerError}>
                          <Select
                            size="sm"
                            value={isRef ? src.referenceId ?? "" : src.tableId ?? ""}
                            onChange={(e) => updateSource(src.key, isRef ? { referenceId: e.target.value || undefined } : { tableId: e.target.value || undefined })}
                            placeholder={isRef ? (references.length ? "Choose a reference…" : "No references yet") : (tables.length ? "Choose a data table…" : "No data tables yet")}
                          >
                            {isRef
                              ? references.map((r) => <option key={r.id} value={r.id}>{r.name}{r.integration ? ` (${r.integration.name})` : ""}</option>)
                              : tables.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                          </Select>
                        </Field>
                        <Field label="Alias" error={err("alias")} description={!err("alias") ? <>Rows carry it as <code className="font-mono">{src.alias || "alias"}.field</code></> : undefined}>
                          <Input size="sm" value={src.alias} onChange={(e) => updateSource(src.key, { alias: e.target.value.replace(/\s+/g, "_") })} className="font-mono" placeholder="alias" maxLength={OBJECT_LIMITS.aliasMax} />
                        </Field>
                      </div>

                      {!src.isPrimary && (
                        <div className="space-y-2 rounded-md border border-border-subtle bg-panel p-2.5">
                          <div className="grid gap-2 sm:grid-cols-2">
                            <Field label="Join type" error={err("joinType")}>
                              <Select size="sm" value={src.joinType ?? "left"} onChange={(e) => updateSource(src.key, { joinType: e.target.value as ObjectJoinType })} options={JOIN_OPTIONS} />
                            </Field>
                            <Field label="Joins to" error={err("joinToAlias")}>
                              <Select size="sm" value={src.joinToAlias ?? ""} onChange={(e) => updateSource(src.key, { joinToAlias: e.target.value || undefined })} placeholder="Choose a source above…">
                                {above.map((s) => <option key={s.key} value={s.alias}>{s.alias} ({sourceTitle(s)})</option>)}
                              </Select>
                            </Field>
                          </div>
                          {(src.joinType ?? "left") !== "cross" && (
                            <div className="grid items-end gap-2 sm:grid-cols-[1fr_auto_1fr]">
                              <JoinFieldPicker
                                label={`Field of ${src.alias || "this source"}`}
                                value={src.joinOnLocal}
                                fields={localFields}
                                freeText={isRef}
                                disabledHint={isRef ? undefined : !src.tableId ? "Choose a data table first" : undefined}
                                error={err("joinOnLocal")}
                                onChange={(value) => updateSource(src.key, { joinOnLocal: value })}
                              />
                              <span className="pb-2 text-center font-mono text-sm text-fg-muted" aria-hidden="true">=</span>
                              <JoinFieldPicker
                                label={`Field of ${src.joinToAlias || "the source it joins to"}`}
                                value={src.joinOnForeign}
                                fields={targetFields}
                                freeText={target?.sourceType === "reference"}
                                disabledHint={!target ? "Choose what it joins to first" : target.sourceType === "table" && !target.tableId ? "That source has no table yet" : undefined}
                                error={err("joinOnForeign")}
                                onChange={(value) => updateSource(src.key, { joinOnForeign: value })}
                              />
                            </div>
                          )}
                          {src.joinToAlias && src.joinOnLocal && src.joinOnForeign && (src.joinType ?? "left") !== "cross" && (
                            <p className="font-mono text-xs text-fg-muted">
                              {JOIN_WORD[src.joinType ?? "left"]} {src.alias} ON {src.alias}.{src.joinOnLocal} = {src.joinToAlias}.{src.joinOnForeign}
                            </p>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
            {show && listIssues.map((issue) => <p key={issue.message} className="text-xs text-danger" role="alert">{issue.message}</p>)}
          </section>

          {testResult && (
            <section aria-label="Test result" className="space-y-2 border-t border-border pt-3">
              <ObjectTestResult result={testResult} />
            </section>
          )}
        </DialogBody>
        <DialogFooter>
          {canTest && (
            <Button variant="secondary" className="mr-auto" leadingIcon={<Play />} loading={testing} onClick={() => void runTest()} disabled={sources.length === 0}>
              {testResult ? "Test again" : "Test"}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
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
      <DialogContent size="xl" title={`Test “${object.name}”`} description="Runs the object as its reference does in a workflow: reads the primary rows, then joins each source. Reference sources make real calls (shown in their call logs).">
        <DialogBody className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-4">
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
                <div className="grid gap-2 sm:grid-cols-2">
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

function cellText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export function ObjectTestResult({ result }: { result: any }) {
  const [showJson, setShowJson] = useState(false)
  const sources = (result?.sources ?? []) as any[]
  const rows = (result?.rows ?? []) as any[]
  const columns = sources.flatMap((s) => (s.fields as string[]).map((field) => ({ alias: s.alias as string, field })))
  const errors = (result?.errors ?? []) as Array<{ alias: string; message: string }>
  const warnings = (result?.warnings ?? []) as string[]
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={errors.length ? "danger" : "success"} dot>{errors.length ? plural(errors.length, "error") : "Ran"}</Badge>
        <span className="num text-ui text-fg">{plural(result?.count ?? rows.length, "row")}</span>
        <span className="num text-ui text-fg-muted">in {result?.timing?.total_ms ?? 0} ms</span>
        {result?.truncated && <Badge tone="warning">Truncated</Badge>}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" leadingIcon={showJson ? <Table /> : <Braces />} onClick={() => setShowJson((v) => !v)}>{showJson ? "Show table" : "Show JSON"}</Button>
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
      {showJson ? (
        <JsonViewer value={{ rows: rows.slice(0, SHOWN_ROWS), count: result?.count, first: rows[0] ?? null }} title="Rows" />
      ) : rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-4 text-center text-ui text-fg-muted">
          {errors.length ? "No rows: fix the failing source and test again." : "No rows. The primary source is empty, the filter matched nothing, or an inner join had no matches."}
        </p>
      ) : (
        <div className="max-h-96 overflow-auto rounded-md border border-border">
          <DataTable label="Test rows">
            <THead>
              <tr>{columns.map((c) => <TH key={`${c.alias}.${c.field}`} className="whitespace-nowrap font-mono text-xs">{c.alias}.{c.field}</TH>)}</tr>
            </THead>
            <TBody>
              {rows.slice(0, SHOWN_ROWS).map((row, i) => (
                <TR key={i}>
                  {columns.map((c) => {
                    const record = row?.[c.alias]
                    return (
                      <TD key={`${c.alias}.${c.field}`} className={cn("max-w-64 truncate whitespace-nowrap text-xs", record == null && "text-fg-subtle")} title={record == null ? "No matching row" : cellText(record?.[c.field])}>
                        {record == null ? "—" : cellText(record?.[c.field])}
                      </TD>
                    )
                  })}
                </TR>
              ))}
            </TBody>
          </DataTable>
        </div>
      )}
      {rows.length > SHOWN_ROWS && <p className="text-xs text-fg-muted">Showing the first {SHOWN_ROWS} of {rows.length} rows.</p>}
      <p className="flex items-center gap-1 text-xs text-fg-muted">
        <ArrowUpRight className="size-3" aria-hidden="true" />
        In a workflow the object&apos;s reference returns <code className="font-mono">rows</code>, <code className="font-mono">count</code> and <code className="font-mono">first</code> (the first row).
      </p>
    </div>
  )
}
