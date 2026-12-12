"use client"

import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { MousePointerClick, Pencil, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Select } from "@/components/ui/select"
import { Input } from "@/components/ui/input"
import { serverQuery } from "@/lib/server-read"
import { CLICK_CHOICE_LABELS, clickKindOf, clickRuleFor, clickRulesOf, defaultClickParams, defaultWorkflowInputs, type ClickChoice } from "@/lib/apps/click-rules"
import { describeAction, type AppRule } from "@/lib/apps/rules"
import { NAMED_ONLY } from "@/lib/apps/widget-events"
import type { ParamMap } from "@/lib/apps/params"
import type { AppWidget, PageFilter } from "@/lib/apps/schema"
import { ObjectPicker } from "./object-picker"
import { eventKeysFor } from "./rules-builder"
import { FormParamsEditor } from "./widget-settings"

/**
 * Widget settings → "On click" (F6): what runs when this widget is clicked,
 * as page rules. "Open a form" (with the clicked value passed as a
 * parameter, mapped like any form parameter), "Open a page" or "Run a
 * workflow" adds the equivalent rule (lib/apps/click-rules.ts) — it is an
 * ordinary rule, listed here and edited in the Rules dialog.
 */
export function ClickRulesEditor({ app, widget, rules, onRulesChange, onEditRule, filters, pages }: {
  app: string
  widget: AppWidget
  rules: AppRule[]
  onRulesChange: (rules: AppRule[]) => void
  /** Open the Rules dialog on this rule. */
  onEditRule: (id: string) => void
  filters: readonly PageFilter[]
  pages: Array<{ slug: string; title: string }>
}) {
  const kind = clickKindOf(widget.type)
  const [adding, setAdding] = useState<ClickChoice["kind"] | null>(null)
  const [formId, setFormId] = useState<string | null>(null)
  const [params, setParams] = useState<ParamMap>({})
  const [pageSlug, setPageSlug] = useState(pages[0]?.slug ?? "")
  const [workflowId, setWorkflowId] = useState<string | null>(null)
  // Open a page: the clicked row's fields as the page's filters ("ticket=_id" → ?f.ticket={{event.row._id}}).
  const [passText, setPassText] = useState("")
  const passFilters = Object.fromEntries(passText.split(/[\n,]/).map((l) => l.split("=").map((x) => x.trim())).filter(([f, k]) => f && k && /^[a-z][a-z0-9_]{0,39}$/.test(f)).map(([f, k]) => [f, k.includes("{{") ? k : `{{event.row.${k}}}`]))
  const eventKeys = eventKeysFor(kind ? { type: kind, widget: widget.id } : undefined, [widget])
  // The chosen form's parameters: prefill them from the click (the clicked value into the first required one).
  const formParams = useQuery({
    queryKey: ["apps", "form-params", app, formId],
    enabled: !!formId && adding === "form",
    staleTime: 60_000,
    queryFn: async () => (await serverQuery("apps.formParams", { app, form: formId! })) as { params: Array<{ name: string; required: boolean }> },
  })
  const [prefilled, setPrefilled] = useState<string | null>(null)
  // Adjusted while rendering: once per chosen form.
  if (formId && formParams.data && prefilled !== formId) {
    setPrefilled(formId)
    if (!Object.keys(params ?? {}).length) setParams(defaultClickParams(formParams.data.params, eventKeys))
  }
  if (!kind) return null
  const mine = clickRulesOf(rules, widget.id)
  const reset = () => { setAdding(null); setFormId(null); setParams({}); setWorkflowId(null); setPassText("") }
  const add = () => {
    const choice: ClickChoice | null = adding === "form" && formId ? { kind: "form", form_id: formId, params }
      : adding === "page" && pageSlug ? { kind: "page", page_slug: pageSlug, ...(Object.keys(passFilters).length ? { filters: passFilters } : {}) }
      : adding === "workflow" && workflowId ? { kind: "workflow", workflow_id: workflowId, inputs: defaultWorkflowInputs(widget.type) }
      : null
    if (!choice) return
    const label = adding === "page" ? pages.find((p) => p.slug === pageSlug)?.title : undefined
    const rule = clickRuleFor(widget, choice, rules.map((r) => r.id), label)
    onRulesChange([...rules, rule])
    reset()
  }
  return (
    <fieldset className="space-y-1.5 rounded-md border border-border p-2" data-click-rules>
      <legend className="flex items-center gap-1 px-1 text-xs font-medium text-fg"><MousePointerClick className="size-3.5" aria-hidden /> On click</legend>
      {mine.map((r) => (
        <div key={r.id} className="flex items-start gap-1 rounded border border-border-subtle px-1.5 py-1" data-click-rule={r.id}>
          <span className="min-w-0 flex-1 text-2xs"><span className="block truncate font-medium text-fg">{r.name || r.id}{!r.enabled && " (off)"}</span><span className="block truncate text-fg-muted">{r.then.map(describeAction).join("; ") || "no actions"}</span></span>
          <IconButton size="sm" label="Edit in Rules" icon={<Pencil />} onClick={() => onEditRule(r.id)} />
          <IconButton size="sm" label="Remove this rule" icon={<Trash2 />} onClick={() => onRulesChange(rules.filter((x) => x.id !== r.id))} />
        </div>
      ))}
      {!mine.length && !adding && <p className="text-2xs text-fg-muted">Nothing runs when it is clicked{NAMED_ONLY.has(widget.type) ? " (it opens as usual)" : ""}.</p>}
      {adding ? (
        <div className="space-y-1.5 rounded-md border border-primary bg-primary-wash p-1.5" data-click-add={adding}>
          {adding === "form" && <>
            <ObjectPicker app={app} kind="form" label="Form" value={formId} onChange={(v) => { setFormId(v); setParams({}) }} />
            <FormParamsEditor app={app} formId={formId} value={params} onChange={setParams} filters={filters} eventKeys={eventKeys} />
            <p className="text-2xs text-fg-muted">Opens in a slide-in panel with the clicked value passed (change it in Rules).</p>
          </>}
          {adding === "page" && <>
            <Select size="sm" aria-label="Page" value={pageSlug} onChange={(e) => setPageSlug(e.target.value)} options={pages.map((p) => ({ value: p.slug, label: p.title }))} />
            <Input size="sm" aria-label="Pass as filters" value={passText} placeholder="Pass the row as filters: ticket=_id, user=userId" onChange={(e) => setPassText(e.target.value)} data-click-pass-filters />
            <p className="text-2xs text-fg-muted">Each pair sets a filter of the page opened (filter id = a field of the clicked row) — e.g. a record page whose widgets read {"{{filter:ticket}}"}. The browser’s Back returns to the list.</p>
          </>}
          {adding === "workflow" && <>
            <ObjectPicker app={app} kind="workflow" label="Workflow" value={workflowId} onChange={setWorkflowId} />
            <p className="text-2xs text-fg-muted">Starts it as the person who clicks (contributors with Start workflows), with inputs {Object.keys(defaultWorkflowInputs(widget.type)).join(", ")} from the click.</p>
          </>}
          <div className="flex gap-1">
            <Button size="sm" onClick={add} disabled={(adding === "form" && !formId) || (adding === "workflow" && !workflowId) || (adding === "page" && !pageSlug)} data-click-add-rule>Add rule</Button>
            <Button size="sm" variant="ghost" onClick={reset}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1">
          {(["form", "page", "workflow"] as const).map((k) => <Button key={k} size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => setAdding(k)} data-click-choice={k}>{CLICK_CHOICE_LABELS[k]}</Button>)}
        </div>
      )}
      <p className="text-2xs text-fg-muted">Each choice adds a page rule (When this widget is clicked → …), shown and edited in Rules. Rules can also set variables, call APIs and more.</p>
    </fieldset>
  )
}
