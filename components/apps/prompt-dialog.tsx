"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { Plus, Trash2 } from "lucide-react"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input, SearchInput } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Checkbox } from "@/components/ui/checkbox"
import { serverQuery } from "@/lib/server-read"
import type { PromptConfig } from "@/lib/apps/schema"
import { insertToken, listRows, missingPromptFields, optionLabel, overLimitPromptFields, promptFieldDisabled, promptFieldShown, promptGroups, sentPromptValues, serialiseList, unpickedAddressFields, visiblePromptFields } from "@/lib/apps/prompt-values"
import { previewValuesKey } from "@/lib/apps/prompt-preview"
import { PromptEmailPreview, PromptTextPreview, type PromptPreviewSource } from "./prompt-email-preview"
import { AddressPromptInput } from "./address-prompt-input"
import { searchIcons } from "@/lib/apps/icon-names"
import { richTextAllow, richTextToMarkdown, sanitizeRichText } from "@/lib/forms/rich-text"
import { RichTextField } from "@/components/forms/rich-text-field"
import { AttachmentsField, FormAttachmentsProvider } from "@/components/forms/attachments-field"
import type { AttachmentFile } from "@/lib/forms/attachments"
import { cn } from "@/lib/utils"
import { appIcon } from "./app-icon"
import { searchMaterialIcons } from "@/lib/icons/material"

/** One picker option (lib/services/app-prompt-options.ts): description is the muted second line. */
export type ReferenceOption = { value: string; label: string; description?: string }

type Field = PromptConfig["fields"][number]
type Source = { app: string; page: string; filters?: Record<string, unknown>; /** The workflow the prompt's rule starts (file fields upload to its start). */ workflowId?: string | null } & Partial<Pick<PromptPreviewSource, "row" | "draft">>

/**
 * A small dialog asking for values before an action runs (rule action
 * "prompt"; a button's start_workflow prompt): resolves the values by field
 * name, or null when cancelled. Every value is text: toggle "true" /
 * "false", multi-select and multiple pickers comma-joined, a list (row
 * editor) as JSON — lib/apps/prompt-values.ts.
 */
export function PromptDialog({ prompt, onDone, source }: { prompt: (PromptConfig & { title: string }) | null; onDone: (values: Record<string, string> | null) => void; source?: Source }) {
  const [values, setValues] = useState<Record<string, string>>({})
  // A new prompt starts from its defaults (adjusted while rendering, once per prompt).
  const [shown, setShown] = useState<typeof prompt>(null)
  // Email preview step (prompt.preview): which values were last previewed.
  const [step, setStep] = useState<"edit" | "preview">("edit")
  const [previewed, setPreviewed] = useState<string | null>(null)
  // Steps layout (prompt.sections + layout "steps"): the step shown.
  const [stepAt, setStepAt] = useState(0)
  if (prompt !== shown) {
    setShown(prompt)
    setStep("edit")
    setPreviewed(null)
    setStepAt(0)
    if (prompt) setValues(Object.fromEntries(prompt.fields.map((f) => [f.name, f.default ?? (f.kind === "toggle" ? "false" : f.kind === "list" ? "[]" : "")])))
  }
  // Fields shown now (show_if over the other fields): only these are checked and sent.
  const visible = prompt ? visiblePromptFields(prompt.fields, values) : []
  const missing = prompt ? [...missingPromptFields(visible, values), ...unpickedAddressFields(visible, values), ...overLimitPromptFields(visible, values).map((name) => ({ name }))] : []
  const done = (v: Record<string, string>) => onDone(prompt ? sentPromptValues(prompt.fields, v) : v)
  const preview = prompt?.preview ?? null
  // preview.required: Send only after the current values were previewed.
  const needsPreview = !!preview?.required && previewed !== previewValuesKey(values)
  const groups = prompt ? promptGroups(prompt.fields, prompt.sections) : []
  const steps = prompt?.layout === "steps" && groups.length > 1
  const stepIndex = steps ? Math.min(stepAt, groups.length - 1) : 0
  const shownGroups = steps ? [groups[stepIndex]] : groups
  const blocked = (names: readonly string[]) => missing.some((m) => names.includes(m.name))
  const lastStep = !steps || stepIndex === groups.length - 1
  const wide = prompt ? prompt.fields.some((f) => f.kind === "list") || prompt.fields.length > 8 || prompt.fields.some((f) => f.width === "half") : false
  return (
    <Dialog open={!!prompt} onOpenChange={(o) => { if (!o) onDone(null) }}>
      {prompt && (
        <DialogContent size={step === "preview" ? "xl" : wide ? "lg" : "md"} title={prompt.title} description={step === "preview" ? "Check the email before it is sent." : prompt.message ?? undefined}>
          {step === "preview" && preview ? (
            <div data-app-prompt-preview>
              <DialogBody>{preview.kind === "text" ? <PromptTextPreview preview={preview} values={sentPromptValues(prompt.fields, values)} source={source} /> : <PromptEmailPreview preview={preview} values={values} source={source} />}</DialogBody>
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={() => setStep("edit")} data-prompt-back>Back to edit</Button>
                <Button type="button" disabled={missing.length > 0} onClick={() => done(values)} data-prompt-submit>{prompt.submit_label || "Send"}</Button>
              </DialogFooter>
            </div>
          ) : (
          <form onSubmit={(e) => { e.preventDefault(); if (!lastStep) { if (!blocked(groups[stepIndex].fields.map((f) => f.name))) setStepAt(stepIndex + 1); return } if (!missing.length && !needsPreview) done(values) }} data-app-prompt>
            <DialogBody className="space-y-3">
              {steps && <p className="text-2xs font-medium uppercase tracking-wide text-fg-subtle" data-prompt-step={stepIndex + 1}>Step {stepIndex + 1} of {groups.length}</p>}
              {shownGroups.map((g, gi) => (
                <fieldset key={g.title ?? `rest-${gi}`} className={cn("space-y-3", g.title && !steps && gi > 0 && "border-t border-border-subtle pt-3")} data-prompt-section={g.title ?? ""}>
                  {g.title && <legend className="text-sm font-semibold text-fg">{g.title}</legend>}
                  {g.description && <p className="-mt-2 text-xs text-fg-muted">{g.description}</p>}
                  <div className="grid grid-cols-2 gap-3">
                    {g.fields.filter((f) => promptFieldShown(f, values)).map((f) => {
                      const id = `prompt-${f.name}`
                      const readOnly = promptFieldDisabled(f, values)
                      const set = (v: string) => setValues((cur) => ({ ...cur, [f.name]: v }))
                      const value = values[f.name] ?? ""
                      return (
                        <div key={f.name} className={cn("space-y-1", f.width === "half" ? "col-span-2 sm:col-span-1" : "col-span-2")}>
                          {f.kind !== "toggle" && <label htmlFor={id} className="block text-sm font-medium text-fg">{f.label}{f.required && <span className="text-danger" aria-hidden> *</span>}</label>}
                          <fieldset disabled={readOnly} className={cn("min-w-0", readOnly && "opacity-60")} data-prompt-disabled={readOnly || undefined}><FieldInput id={id} field={f} value={value} set={set} source={source} values={values} setKey={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} /></fieldset>
                          {f.help && <p className="text-2xs text-fg-muted" data-prompt-help>{f.help}</p>}
                        </div>
                      )
                    })}
                  </div>
                </fieldset>
              ))}
              {/* A live text preview (a webhook payload): under the fields, refreshed as the values change. */}
              {lastStep && preview?.kind === "text" && preview.trigger === "live" && <PromptTextPreview preview={preview} values={sentPromptValues(prompt.fields, values)} source={source} live />}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => (steps && stepIndex > 0 ? setStepAt(stepIndex - 1) : onDone(null))} data-prompt-back-step={steps && stepIndex > 0 ? "" : undefined}>{steps && stepIndex > 0 ? "Back" : "Cancel"}</Button>
              {lastStep && preview && !(preview.kind === "text" && preview.trigger === "live") && <Button type="button" variant="secondary" disabled={missing.length > 0} onClick={() => { setPreviewed(previewValuesKey(values)); setStep("preview") }} data-prompt-preview>{preview.label || "Preview"}</Button>}
              {lastStep
                ? <Button type="submit" disabled={missing.length > 0 || needsPreview} title={needsPreview ? "Preview the email first" : undefined} data-prompt-submit>{prompt.submit_label || "Continue"}</Button>
                : <Button type="button" disabled={blocked(groups[stepIndex].fields.map((f) => f.name))} onClick={() => setStepAt(stepIndex + 1)} data-prompt-next>Next</Button>}
            </DialogFooter>
          </form>
          )}
        </DialogContent>
      )}
    </Dialog>
  )
}

export function FieldInput({ id, field: f, value, set, source, values, setKey }: { id: string; field: Field; value: string; set: (v: string) => void; source?: Source; values?: Record<string, string>; setKey?: (key: string, v: string) => void }) {
  switch (f.kind) {
    case "textarea": return <TextWithLimit id={id} field={f} value={value} set={set} multiline source={source} values={values} />
    case "text": return <TextWithLimit id={id} field={f} value={value} set={set} source={source} values={values} />
    case "select": return <Select id={id} value={value} onChange={(e) => set(e.target.value)} options={[{ value: "", label: "Choose…" }, ...(f.options ?? []).map((o) => ({ value: o, label: optionLabel(f.option_labels, o) }))]} data-prompt-field={f.name} />
    case "rich_text": return <RichTextPrompt id={id} field={f} value={value} set={set} source={source} values={values} />
    case "file": return <PromptFiles id={id} field={f} value={value} set={set} source={source} kept={values?.[`${f.name}_kept`]} setKey={setKey} />
    case "color": return <ColorChoice id={id} field={f} value={value} set={set} />
    case "icon": return <IconChoice id={id} field={f} value={value} set={set} />
    case "toggle": return <Switch checked={value === "true"} onCheckedChange={(v) => set(v ? "true" : "false")} label={f.label} data-prompt-field={f.name} />
    case "multi_select": {
      const picked = value ? value.split(",").map((x) => x.trim()).filter(Boolean) : []
      return (
        <div id={id} role="group" aria-label={f.label} className="flex flex-wrap gap-x-4 gap-y-1" data-prompt-field={f.name}>
          {(f.options ?? []).map((o) => <Checkbox key={o} label={optionLabel(f.option_labels, o)} checked={picked.includes(o)} onChange={(e) => set((e.target.checked ? [...picked, o] : picked.filter((x) => x !== o)).join(","))} />)}
        </div>
      )
    }
    case "reference": return <ReferencePicker id={id} field={f} value={value} set={set} source={source} />
    case "list": return <ListEditor field={f} value={value} set={set} />
    case "address": return <AddressPromptInput id={id} field={f} value={value} set={set} setKey={setKey ?? (() => {})} picked={values?.[`${f.name}_address`]} source={source} />
    default: return <Input id={id} type={f.kind === "number" ? "number" : f.kind === "date" ? "date" : f.kind === "datetime" ? "datetime-local" : "text"} value={value} placeholder={f.placeholder ?? undefined} required={f.required} onChange={(e) => set(e.target.value)} data-prompt-field={f.name} />
  }
}

/**
 * Text / textarea with an optional max_length (a live "123 / 4,000" counter,
 * warning colour near the limit, danger over it — Continue is blocked over
 * it and the server checks it too) and token chips that insert at the cursor.
 */
/** Token chips a field's tokens_reference reads (following the other prompt values) — rendered only for such a field. */
function useReferenceTokens(f: Field, source: Source | undefined, values: Record<string, string> | undefined): Array<{ token: string; label: string }> {
  const ref = f.tokens_reference
  // The other fields' values only: typing in this field doesn't re-read.
  const others = useMemo(() => Object.fromEntries(Object.entries(values ?? {}).filter(([k]) => k !== f.name && !k.endsWith("_kept"))), [values, f.name])
  const q = useQuery({
    queryKey: ["apps", "promptTokens", source?.app, source?.page, f.name, ref?.reference_id, others],
    enabled: !!ref?.reference_id && !!source,
    queryFn: async () => (await serverQuery("apps.promptTokens", { app: source!.app, page: source!.page, field: f.name, reference_id: ref!.reference_id, values: others, filters: (source!.filters ?? {}) as never, draft: source!.draft ?? null })) as { tokens: Array<{ token: string; label: string }> },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  })
  return (q.data?.tokens ?? []).filter((t) => !(f.tokens ?? []).some((o) => o.token === t.token))
}

/** The extra chips of a field with tokens_reference (a child, so fields without one read nothing). */
function ReferenceTokenChips({ field: f, source, values, onInsert }: { field: Field; source?: Source; values?: Record<string, string>; onInsert: (token: string) => void }) {
  const tokens = useReferenceTokens(f, source, values)
  return <>{tokens.map((t) => <button key={t.token} type="button" onClick={() => onInsert(t.token)} className="rounded-full border border-dashed border-border px-2 py-0.5 text-2xs text-fg-muted hover:bg-subtle" title={t.token} data-prompt-token={t.token} data-prompt-token-ref>{t.label}</button>)}</>
}

/** A rich text field's chips: its own and, with tokens_reference, the read ones (given to the editor's chip row). */
function RichTextWithRefTokens(props: { field: Field; source?: Source; values?: Record<string, string>; render: (tokens: Array<{ token: string; label: string }>) => React.ReactNode }) {
  const read = useReferenceTokens(props.field, props.source, props.values)
  return <>{props.render([...(props.field.tokens ?? []), ...read])}</>
}

function TextWithLimit({ id, field: f, value, set, multiline = false, source, values }: { id: string; field: Field; value: string; set: (v: string) => void; multiline?: boolean; source?: Source; values?: Record<string, string> }) {
  const el = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const tokens = f.tokens ?? []
  const count = [...value].length
  const max = f.max_length
  const near = max ? count >= max * 0.8 : false
  const over = max ? count > max : false
  const showCount = !!max && (f.show_counter || near)
  const insert = (token: string) => {
    const node = el.current
    const r = insertToken(value, token, node?.selectionStart ?? value.length, node?.selectionEnd ?? value.length)
    set(r.text)
    requestAnimationFrame(() => { node?.focus(); node?.setSelectionRange(r.caret, r.caret) })
  }
  const common = { id, ref: el, value, placeholder: f.placeholder ?? undefined, required: f.required, onChange: (e: React.ChangeEvent<HTMLInputElement & HTMLTextAreaElement>) => set(e.target.value), "aria-invalid": over || undefined, "aria-describedby": showCount ? `${id}-count` : undefined, "data-prompt-field": f.name }
  return (
    <div className="space-y-1">
      {multiline ? <Textarea rows={5} {...common} /> : <Input type="text" {...common} />}
      {(showCount || tokens.length || f.tokens_reference) ? (
        <div className="flex flex-wrap items-center gap-1" data-prompt-tokens>
          {f.tokens_reference && <ReferenceTokenChips field={f} source={source} values={values} onInsert={insert} />}
          {tokens.map((t) => <button key={t.token} type="button" onClick={() => insert(t.token)} className="rounded-full border border-border px-2 py-0.5 text-2xs text-fg-muted hover:bg-subtle" title={t.token} data-prompt-token={t.token}>{t.label}</button>)}
          {showCount && <span id={`${id}-count`} className={cn("num ml-auto text-2xs", over ? "font-medium text-danger" : near ? "text-warning" : "text-fg-muted")} aria-live="polite" data-prompt-counter>{count.toLocaleString("en-US")} / {max!.toLocaleString("en-US")}</span>}
        </div>
      ) : null}
      {over && <p role="alert" className="text-2xs text-danger">At most {max!.toLocaleString("en-US")} characters.</p>}
    </div>
  )
}

/**
 * Rich text (the forms' toolbar editor): the value sent is sanitised HTML or
 * Markdown (output); max_length counts the text; tokens insert at the cursor.
 */
function RichTextPrompt({ id, field: f, value, set, source, values }: { id: string; field: Field; value: string; set: (v: string) => void; source?: Source; values?: Record<string, string> }) {
  // The editor keeps HTML; a Markdown field sends its Markdown form.
  const allow = richTextAllow(f)
  const [html, setHtml] = useState(() => (f.output === "markdown" ? sanitizeRichText(value, allow) : value))
  return (
    <div data-prompt-field={f.name} data-prompt-rich-text={f.output ?? "html"}>
      {(() => {
        const editor = (tokens: Array<{ token: string; label: string }> | undefined) => <RichTextField id={id} value={html} placeholder={f.placeholder ?? undefined} required={f.required} config={{ max_length: f.max_length, toolbar: f.toolbar ?? "basic", ...(f.colors?.length ? { colors: f.colors } : {}), ...(f.tables ? { tables: true } : {}) }} tokens={tokens?.length ? tokens : undefined}
          onChange={(h) => { setHtml(h); set(f.output === "markdown" ? richTextToMarkdown(h, f.markdown ?? {}) : h) }} />
        return f.tokens_reference ? <RichTextWithRefTokens field={f} source={source} values={values} render={editor} /> : editor(f.tokens)
      })()}
    </div>
  )
}

/**
 * Files for the workflow the prompt starts: uploaded to that workflow's start
 * (its Attachments input of the same name — the server applies that input's
 * rules and binds the files to the run when it starts), value = the file ids
 * comma-joined. Existing files (default: URLs) show as removable thumbnails;
 * the kept ones are <name>_kept (a JSON list).
 */
function PromptFiles({ id, field: f, value, set, source, kept, setKey }: { id: string; field: Field; value: string; set: (v: string) => void; source?: Source; kept?: string; setKey?: (key: string, v: string) => void }) {
  const [files, setFiles] = useState<AttachmentFile[]>([])
  const existing = useMemo(() => promptExistingFiles(f.default), [f.default])
  const keptList = kept !== undefined ? (() => { try { return JSON.parse(kept) as string[] } catch { return existing } })() : existing
  if (!source?.workflowId) return <p className="text-xs text-fg-muted" data-prompt-field={f.name}>Files can be added when this button starts a workflow with an Attachments input named “{f.name}”.</p>
  // Kept files count toward max_files: only the room left can be uploaded (the "sixth photo" when five are kept).
  const room = promptFileRoom(f.files?.max_files, keptList.length)
  const field = { key: f.name, label: f.label, type: "attachments" as const, attachments: { ...(f.files ?? {}), ...(room !== null ? { max_files: Math.max(1, room) } : {}) } }
  return (
    <div className="space-y-2" data-prompt-field={f.name} data-prompt-files>
      {keptList.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label={`${f.label}: current files`}>
          {keptList.map((url) => (
            <li key={url} className="relative">
              {/^https:\/\/\S+\.(png|jpe?g|gif|webp|avif)(\?|$)/i.test(url)
                // eslint-disable-next-line @next/next/no-img-element -- an existing https image of the record
                ? <img src={url} alt="" className="size-16 rounded-md border border-border object-cover" referrerPolicy="no-referrer" />
                : <span className="inline-flex h-16 max-w-40 items-center truncate rounded-md border border-border px-2 text-xs">{url.split("/").pop()}</span>}
              <button type="button" aria-label="Remove this file" onClick={() => setKey?.(`${f.name}_kept`, JSON.stringify(keptList.filter((u) => u !== url)))} className="absolute -right-1.5 -top-1.5 rounded-full border border-border bg-panel px-1 text-2xs" data-kept-remove>×</button>
            </li>
          ))}
        </ul>
      )}
      {room === 0 && !files.length
        ? <p className="text-xs text-fg-muted" data-prompt-files-full>{f.files?.max_files} files is the most — remove one to add another.</p>
        : <FormAttachmentsProvider source={{ kind: "start", workflowId: source.workflowId }}>
          <AttachmentsField field={field as never} id={id} value={files} onChange={(next) => { const capped = room === null ? next : next.slice(0, Math.max(0, room)); setFiles(capped); set(capped.map((x) => x.id).join(",")); if (kept === undefined && existing.length) setKey?.(`${f.name}_kept`, JSON.stringify(existing)) }} />
        </FormAttachmentsProvider>}
      {value && <span className="sr-only">{value.split(",").length} files added</span>}
    </div>
  )
}

/** Files that can still be uploaded: max_files less the kept ones (null: no limit set). */
export function promptFileRoom(maxFiles: number | null | undefined, kept: number): number | null {
  return typeof maxFiles === "number" ? Math.max(0, maxFiles - kept) : null
}

/** Existing file URLs from a file field's default (a JSON list or comma-joined); https only. */
export function promptExistingFiles(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return []
  let list: unknown[] = []
  try { const v = JSON.parse(raw); list = Array.isArray(v) ? v : [v] } catch { list = raw.split(",") }
  return list.map((x) => (typeof x === "string" ? x.trim() : x && typeof x === "object" && typeof (x as { url?: unknown }).url === "string" ? String((x as { url: string }).url) : "")).filter((u) => /^https:\/\//i.test(u)).slice(0, 20)
}

const HEX = /^#[0-9a-f]{6}$/i

/** Colour swatches (options) and, with allow_custom, any #rrggbb; the value is the hex. */
function ColorChoice({ id, field: f, value, set }: { id: string; field: Field; value: string; set: (v: string) => void }) {
  const swatches = (f.options ?? []).filter((o) => HEX.test(o))
  return (
    <div id={id} role="radiogroup" aria-label={f.label} className="flex flex-wrap items-center gap-1.5" data-prompt-field={f.name}>
      {swatches.map((c) => <button key={c} type="button" role="radio" aria-checked={value.toLowerCase() === c.toLowerCase()} aria-label={optionLabel(f.option_labels, c)} title={optionLabel(f.option_labels, c)} onClick={() => set(c)} className={cn("size-7 rounded-full border border-border ring-offset-2 ring-offset-[var(--theme-card-bg)]", value.toLowerCase() === c.toLowerCase() && "ring-2 ring-[var(--theme-primary)]")} style={{ background: c }} data-swatch={c} />)}
      {(f.allow_custom || !swatches.length) && <input type="color" aria-label={`${f.label}: custom colour`} value={HEX.test(value) ? value : "#000000"} onChange={(e) => set(e.target.value)} className="size-7 cursor-pointer rounded border border-border bg-transparent" />}
      {HEX.test(value) && <span className="font-mono text-2xs text-fg-muted">{value}</span>}
    </div>
  )
}

/** An icon from the field's options, or any icon (searchable); the value is the icon name. */
function IconChoice(props: { id: string; field: Field; value: string; set: (v: string) => void }) {
  return props.field.icon_set === "material" && !props.field.options?.length ? <MaterialIconChoice {...props} /> : <IconGrid {...props} />
}

/** Material: the names load on demand (lib/icons/material.ts); the value is the bare name ("school"). */
function MaterialIconChoice(props: { id: string; field: Field; value: string; set: (v: string) => void }) {
  const [q, setQ] = useState("")
  const found = useQuery({ queryKey: ["icons", "material-search", q], queryFn: () => searchMaterialIcons(q, 64), staleTime: Infinity, placeholderData: keepPreviousData })
  return <IconGrid {...props} q={q} setQ={setQ} names={found.data ?? []} />
}

function IconGrid({ id, field: f, value, set, q: qOuter, setQ: setQOuter, names: given }: { id: string; field: Field; value: string; set: (v: string) => void; q?: string; setQ?: (v: string) => void; names?: string[] }) {
  const [qLocal, setQLocal] = useState("")
  const q = qOuter ?? qLocal
  const setQ = setQOuter ?? setQLocal
  const material = f.icon_set === "material"
  const names = given ?? (f.options?.length ? f.options.filter((n) => !q || n.toLowerCase().includes(q.toLowerCase())) : searchIcons(q, 64))
  return (
    <div className="space-y-1" data-prompt-field={f.name}>
      {(!f.options?.length || f.options.length > 16) && <SearchInput size="sm" value={q} onValueChange={setQ} placeholder="Search icons…" aria-label={`Search ${f.label}`} />}
      <div id={id} role="radiogroup" aria-label={f.label} className="grid max-h-40 grid-cols-8 gap-1 overflow-y-auto">
        {names.map((n) => {
          const Icon = appIcon(n, material ? "material" : null)
          return <button key={n} type="button" role="radio" aria-checked={value === n} aria-label={optionLabel(f.option_labels, n)} title={optionLabel(f.option_labels, n)} onClick={() => set(n)} className={cn("inline-flex size-8 items-center justify-center rounded-md border", value === n ? "border-primary bg-primary-wash text-primary-text" : "border-transparent text-fg-muted hover:bg-subtle")}><Icon className="size-4" aria-hidden /></button>
        })}
      </div>
    </div>
  )
}

/** Options from an API reference (the field saved on the page, read on the server); search narrows them. */
export function ReferencePicker({ id, field: f, value, set, source }: { id: string; field: Field; value: string; set: (v: string) => void; source?: Source }) {
  const [q, setQ] = useState("")
  // Typing asks once it pauses (not once per key: a search-as-you-type picker over an API is one call per keystroke otherwise).
  const [term, setTerm] = useState("")
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t) }, [q])
  const ref = f.options_reference
  const opts = useQuery({
    queryKey: ["apps", "promptOptions", source?.app, source?.page, f.name, ref?.reference_id, term, source?.filters ?? null],
    enabled: !!source && !!ref?.reference_id,
    queryFn: async () => (await serverQuery("apps.promptOptions", { app: source!.app, page: source!.page, field: f.name, reference_id: ref!.reference_id, q: term || null, filters: (source!.filters ?? {}) as never })) as { options: ReferenceOption[]; truncated: boolean },
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  })
  const picked = value ? value.split(",").map((x) => x.trim()).filter(Boolean) : []
  const options = opts.data?.options ?? []
  // Labels of options seen so far: the Selected line shows labels, not raw values, after a search hides them.
  const [labels, setLabels] = useState<Record<string, string>>({})
  if (options.some((o) => labels[o.value] !== o.label)) setLabels((cur) => ({ ...cur, ...Object.fromEntries(options.map((o) => [o.value, o.label])) }))
  const hidden = picked.some((v) => !options.some((o) => o.value === v))
  return (
    <div className="space-y-1" data-prompt-field={f.name}>
      <SearchInput size="sm" value={q} onValueChange={setQ} placeholder={f.placeholder ?? `Search ${f.label.toLowerCase()}…`} aria-label={`Search ${f.label}`} />
      <div id={id} role="listbox" aria-label={f.label} aria-multiselectable={f.multiple || undefined} className="max-h-48 overflow-auto rounded-md border border-border">
        {opts.isPending ? <p className="p-2 text-xs text-fg-muted">Loading…</p> : !options.length ? <p className="p-2 text-xs text-fg-muted">{opts.error ? "These options aren’t available right now." : "Nothing matches."}</p> : options.map((o) => {
          const on = picked.includes(o.value)
          return (
            <button key={o.value} type="button" role="option" aria-selected={on} className={`flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-sm hover:bg-subtle ${on ? "bg-primary-wash" : ""}`}
              onClick={() => set(f.multiple ? (on ? picked.filter((x) => x !== o.value) : [...picked, o.value]).join(",") : on ? "" : o.value)}>
              <ReferenceOptionText option={o} />
            </button>
          )
        })}
      </div>
      {hidden && <p className="truncate text-2xs text-fg-muted" data-prompt-picked>Selected: {picked.map((v) => labels[v] ?? v).join(", ")}</p>}
      {opts.data?.truncated && <p className="text-2xs text-fg-muted">Showing the first options — search to narrow them.</p>}
    </div>
  )
}

/**
 * An option's text: the label, then its description as a smaller muted
 * second line; with no description the raw value on the right, unless it is
 * the same as the label.
 */
export function ReferenceOptionText({ option: o }: { option: ReferenceOption }) {
  if (o.description) return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{o.label}</span>
      <span className="truncate text-2xs text-fg-muted" data-option-description>{o.description}</span>
    </span>
  )
  return <><span className="truncate">{o.label}</span>{o.label !== o.value && <span className="shrink-0 font-mono text-2xs text-fg-muted" data-option-value>{o.value}</span>}</>
}

/** Rows of values (the field's columns); the value is the rows as JSON. */
function ListEditor({ field: f, value, set }: { field: Field; value: string; set: (v: string) => void }) {
  const columns = f.columns?.length ? f.columns : [{ name: "value", label: "Value", kind: "text" as const }]
  const rows = listRows(value)
  const write = (next: Array<Record<string, string>>) => set(serialiseList(next, columns))
  const max = f.max_rows ?? 20
  return (
    <div className="space-y-1" data-prompt-field={f.name} data-prompt-list>
      {rows.map((row, i) => (
        <div key={i} className="grid items-center gap-1" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr)) auto` }}>
          {columns.map((c) => c.kind === "toggle"
            ? <Switch key={c.name} checked={row[c.name] === "true"} onCheckedChange={(v) => write(rows.map((r, j) => (j === i ? { ...r, [c.name]: v ? "true" : "false" } : r)))} label={c.label} />
            : c.kind === "select"
              ? <Select key={c.name} size="sm" aria-label={`${c.label}, row ${i + 1}`} value={row[c.name] ?? ""} onChange={(e) => write(rows.map((r, j) => (j === i ? { ...r, [c.name]: e.target.value } : r)))} options={[{ value: "", label: c.label }, ...(c.options ?? []).map((o) => ({ value: o, label: o }))]} />
              : <Input key={c.name} size="sm" type={c.kind === "number" ? "number" : c.kind === "date" ? "date" : "text"} aria-label={`${c.label}, row ${i + 1}`} placeholder={c.label} value={row[c.name] ?? ""} onChange={(e) => write(rows.map((r, j) => (j === i ? { ...r, [c.name]: e.target.value } : r)))} />)}
          <IconButton size="sm" label={`Remove row ${i + 1}`} icon={<Trash2 />} onClick={() => write(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <Button type="button" size="sm" variant="ghost" leadingIcon={<Plus />} disabled={rows.length >= max} onClick={() => write([...rows, Object.fromEntries(columns.map((c) => [c.name, c.kind === "toggle" ? "false" : ""]))])}>Add a row</Button>
    </div>
  )
}
