'use client'

/**
 * Agent parameters in the UI (lib/agents/parameters.ts), reusable:
 *
 *  - AgentParametersEditor: the agent builder's "Parameters" section — the
 *    declarations (name, label, description, type, required, default,
 *    choices, fields, table);
 *  - AgentParameterForm: a form generated from the declarations (the test
 *    console, evaluation test cases) — the workflow start form's fields
 *    (components/automations/run-workflow-dialog WorkflowInputFields) for
 *    scalar / JSON types, plus a file picker sending inline files;
 *  - toParameterValues / formValuesFromParameters / parameterFormErrors:
 *    form state ⇄ the `parameters` object every entry point takes.
 */
import { useId, useMemo, useState } from 'react'
import { Plus, Trash2, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Field } from '@/components/ui/field'
import { InlineNotice } from '@/components/ui/inline-notice'
import { WorkflowInputFields } from '@/components/automations/run-workflow-dialog'
import type { WorkflowInputError, WorkflowInputField } from '@/lib/workflow-inputs'
import {
  AGENT_PARAMETER_FIELD_TYPES, AGENT_PARAMETER_LIMITS, AGENT_PARAMETER_TYPE_LABELS, AGENT_PARAMETER_TYPES,
  coerceAgentParameters, normalizeAgentParameters, parameterFormType,
  type AgentParameterField, type AgentParameterSpec, type AgentParameterType, type InlineFileValue,
} from '@/lib/agents/parameters'

/* ── Declarations (agent builder) ───────────────────────────────────── */

/** A declaration as the builder edits it (loose: the save normalises and checks). */
export type EditableParameter = Partial<AgentParameterSpec> & { name: string; type: AgentParameterType }

const HAS_DEFAULT = new Set<AgentParameterType>(['string', 'text', 'number', 'boolean', 'date', 'datetime', 'choice', 'object', 'collection'])
const HAS_TABLE = new Set<AgentParameterType>(['record', 'collection'])
const HAS_FIELDS = new Set<AgentParameterType>(['object', 'collection'])

function defaultText(p: EditableParameter): string {
  const v = p.default
  if (v === undefined || v === null) return ''
  return typeof v === 'string' ? v : JSON.stringify(v)
}

function parseDefault(type: AgentParameterType, text: string): unknown {
  if (!text.trim()) return undefined
  if (type === 'object' || type === 'collection') { try { return JSON.parse(text) } catch { return text } }
  if (type === 'number') return Number.isFinite(Number(text)) ? Number(text) : text
  if (type === 'boolean') return text === 'true'
  return text
}

export function AgentParametersEditor({ value, onChange, dataTables = [] }: {
  value: EditableParameter[]
  onChange: (next: EditableParameter[]) => void
  dataTables?: ReadonlyArray<{ id: string; name: string }>
}) {
  const problems = useMemo(() => normalizeAgentParameters(value).errors, [value])
  const set = (i: number, patch: Partial<EditableParameter>) => onChange(value.map((p, j) => (j === i ? { ...p, ...patch } : p)))
  const remove = (i: number) => onChange(value.filter((_, j) => j !== i))
  const add = () => onChange([...value, { name: `param_${value.length + 1}`, type: 'string', description: '' }])

  return (
    <div className="space-y-2" data-testid="agent-parameters-editor">
      {value.length === 0 && (
        <p className="text-xs text-fg-muted">No parameters: callers send only a message. Add parameters to take typed inputs — text, numbers, choices, JSON objects, collections of rows, files or a data table record.</p>
      )}
      {value.map((p, i) => (
        <div key={i} className="space-y-2 rounded-md bg-subtle p-3" data-parameter={p.name}>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-[1fr_1fr_12rem_auto]">
            <Field label="Name (key)">
              <Input size="sm" value={p.name} className="font-mono" placeholder="customer"
                onChange={(e) => set(i, { name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') })} />
            </Field>
            <Field label="Label" optional>
              <Input size="sm" value={p.label ?? ''} placeholder="Customer" onChange={(e) => set(i, { label: e.target.value || undefined })} />
            </Field>
            <Field label="Type">
              <Select size="sm" value={p.type} onChange={(e) => {
                const type = e.target.value as AgentParameterType
                set(i, { type, ...(HAS_DEFAULT.has(type) ? {} : { default: undefined }), ...(type === 'choice' ? {} : { options: undefined }), ...(HAS_FIELDS.has(type) ? {} : { fields: undefined }), ...(HAS_TABLE.has(type) ? {} : { table_id: undefined }) })
              }}>
                {AGENT_PARAMETER_TYPES.map((t) => <option key={t} value={t}>{AGENT_PARAMETER_TYPE_LABELS[t]}</option>)}
              </Select>
            </Field>
            <div className="flex items-end gap-2 pb-1">
              <Checkbox checked={Boolean(p.required)} onChange={(e) => set(i, { required: e.target.checked || undefined })} label="Required" />
              <IconButton size="sm" variant="danger-ghost" label={`Remove parameter ${p.name}`} icon={<X />} onClick={() => remove(i)} />
            </div>
          </div>
          <Field label="Description (shown to the model)" optional>
            <Input size="sm" value={p.description ?? ''} placeholder="What this is and how the agent should use it" onChange={(e) => set(i, { description: e.target.value || undefined })} />
          </Field>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {p.type === 'choice' && (
              <Field label="Choices" description="Separated by commas.">
                <Input size="sm" value={(p.options ?? []).join(', ')} placeholder="low, medium, high"
                  onChange={(e) => set(i, { options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
              </Field>
            )}
            {HAS_DEFAULT.has(p.type) && (
              <Field label="Default" optional>
                {p.type === 'boolean'
                  ? (
                    <Select size="sm" value={p.default === undefined ? '' : String(p.default)} onChange={(e) => set(i, { default: e.target.value === '' ? undefined : e.target.value === 'true' })}>
                      <option value="">(none)</option><option value="true">Yes</option><option value="false">No</option>
                    </Select>
                  )
                  : <Input size="sm" value={defaultText(p)} className={p.type === 'object' || p.type === 'collection' ? 'font-mono' : undefined}
                      placeholder={p.type === 'collection' ? '[]' : p.type === 'object' ? '{}' : ''}
                      onChange={(e) => set(i, { default: parseDefault(p.type, e.target.value) })} />}
              </Field>
            )}
            {HAS_TABLE.has(p.type) && (
              <Field label={p.type === 'record' ? 'Data table' : 'Rows from data table'} optional={p.type === 'collection'}
                description={p.type === 'record' ? 'Callers pass a row id; the row is read with their access.' : 'Callers may pass rows, or name this table\'s rows (view, filters); they are read with the caller\'s access.'}>
                <Select size="sm" value={p.table_id ?? ''} onChange={(e) => set(i, { table_id: e.target.value || undefined })}>
                  <option value="">{p.type === 'record' ? 'Any table (callers say which)' : 'Any rows (none by reference)'}</option>
                  {dataTables.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </Select>
              </Field>
            )}
            {p.type === 'collection' && (
              <Field label="Most items" optional description={`Up to ${AGENT_PARAMETER_LIMITS.collectionItems.toLocaleString('en-US')}.`}>
                <Input size="sm" type="number" min={1} max={AGENT_PARAMETER_LIMITS.collectionItems} value={p.max_items ?? ''} className="num"
                  onChange={(e) => set(i, { max_items: e.target.value ? Number(e.target.value) : undefined })} />
              </Field>
            )}
          </div>
          {HAS_FIELDS.has(p.type) && (
            <FieldsEditor label={p.type === 'collection' ? 'Item fields (optional)' : 'Fields (optional)'} value={p.fields ?? []} onChange={(fields) => set(i, { fields: fields.length ? fields : undefined })} />
          )}
        </div>
      ))}
      <Button variant="secondary" size="sm" onClick={add} leadingIcon={<Plus />}>Add parameter</Button>
      {problems.length > 0 && <InlineNotice tone="warning" message={<span data-testid="agent-parameter-problems">{problems.join(' · ')}</span>} />}
    </div>
  )
}

function FieldsEditor({ label, value, onChange }: { label: string; value: AgentParameterField[]; onChange: (next: AgentParameterField[]) => void }) {
  const set = (i: number, patch: Partial<AgentParameterField>) => onChange(value.map((f, j) => (j === i ? { ...f, ...patch } : f)))
  return (
    <div className="rounded-md bg-panel p-2">
      <p className="mb-1 text-xs font-medium text-fg">{label}</p>
      <div className="space-y-1">
        {value.map((f, i) => (
          <div key={i} className="grid grid-cols-[1fr_8rem_1fr_auto_auto] items-center gap-1">
            <Input size="sm" aria-label="Field name" value={f.name} className="font-mono" placeholder="amount_usd" onChange={(e) => set(i, { name: e.target.value })} />
            <Select size="sm" aria-label="Field type" value={f.type} onChange={(e) => set(i, { type: e.target.value as AgentParameterField['type'] })}>
              {AGENT_PARAMETER_FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </Select>
            <Input size="sm" aria-label="Field description" value={f.description ?? ''} placeholder="Description" onChange={(e) => set(i, { description: e.target.value || undefined })} />
            <Checkbox checked={Boolean(f.required)} onChange={(e) => set(i, { required: e.target.checked || undefined })} label="Req." />
            <IconButton size="sm" variant="ghost" label="Remove field" icon={<Trash2 />} onClick={() => onChange(value.filter((_, j) => j !== i))} />
          </div>
        ))}
      </div>
      <button type="button" className="mt-1 flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => onChange([...value, { name: '', type: 'string' }])}><Plus size={11} /> Field</button>
    </div>
  )
}

/* ── Values (test console, evaluation cases) ────────────────────────── */

/** Form state: text / JSON as typed, checkboxes as booleans, files as inline files. */
export type ParameterFormValues = Record<string, string | boolean | InlineFileValue[]>

const isFileType = (t: AgentParameterType) => t === 'file' || t === 'files'

/** The declarations as the start form's fields (files are drawn separately). */
export function parameterInputFields(specs: readonly AgentParameterSpec[]): WorkflowInputField[] {
  return specs.filter((s) => !isFileType(s.type)).map((s) => ({
    key: s.name,
    label: s.label || s.name,
    type: parameterFormType(s) as WorkflowInputField['type'],
    required: Boolean(s.required) && s.default === undefined,
    default: s.default ?? null,
    description: [s.description, s.type === 'record' ? 'A row id of the data table' : null, s.type === 'collection' ? 'A JSON list, or {"table_id": "…", "view_id": "…"} for a table\'s rows' : null].filter(Boolean).join(' — ') || null,
    options: s.options?.map((o) => ({ value: o, label: o })) ?? null,
  }))
}

/** Initial form state from saved values (eval cases) or the defaults. */
export function formValuesFromParameters(specs: readonly AgentParameterSpec[], saved?: Record<string, unknown> | null): ParameterFormValues {
  const out: ParameterFormValues = {}
  for (const s of specs) {
    const v = saved && Object.prototype.hasOwnProperty.call(saved, s.name) ? saved[s.name] : s.default
    if (isFileType(s.type)) { out[s.name] = Array.isArray(v) ? (v as InlineFileValue[]).filter((f) => f && typeof f === 'object' && 'content_base64' in f) : v && typeof v === 'object' && 'content_base64' in (v as object) ? [v as InlineFileValue] : []; continue }
    if (s.type === 'boolean') { out[s.name] = v === true; continue }
    out[s.name] = v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'number' ? String(v) : JSON.stringify(v, null, 2)
  }
  return out
}

/** Form state → the `parameters` object (blanks left out; the server coerces and checks again). */
export function toParameterValues(specs: readonly AgentParameterSpec[], values: ParameterFormValues): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const s of specs) {
    const v = values[s.name]
    if (isFileType(s.type)) {
      const files = Array.isArray(v) ? v : []
      if (files.length) out[s.name] = s.type === 'file' ? files[0] : files
      continue
    }
    if (typeof v === 'boolean') { out[s.name] = v; continue }
    if (typeof v !== 'string' || !v.trim()) continue
    out[s.name] = (s.type === 'object' || s.type === 'collection') ? (() => { try { return JSON.parse(v) } catch { return v } })() : v
  }
  return out
}

/** Client-side check (the same rules as the server, references unresolved). */
export function parameterFormErrors(specs: readonly AgentParameterSpec[], values: ParameterFormValues): WorkflowInputError[] {
  const checked = coerceAgentParameters(specs, toParameterValues(specs, values))
  return checked.errors.map((e) => ({ field: e.parameter, message: e.message }))
}

function readAsBase64(file: File): Promise<InlineFileValue> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result ?? '')
      resolve({ name: file.name, mime_type: file.type || 'application/octet-stream', content_base64: url.slice(url.indexOf(',') + 1) })
    }
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

export function AgentParameterForm({ specs, values, onChange, errors = [], idPrefix = 'agent-param' }: {
  specs: readonly AgentParameterSpec[]
  values: ParameterFormValues
  onChange: (name: string, value: string | boolean | InlineFileValue[]) => void
  errors?: readonly WorkflowInputError[]
  idPrefix?: string
}) {
  const fields = useMemo(() => parameterInputFields(specs), [specs])
  const fileSpecs = specs.filter((s) => isFileType(s.type))
  const scalar: Record<string, string | boolean> = {}
  for (const f of fields) { const v = values[f.key]; scalar[f.key] = typeof v === 'boolean' || typeof v === 'string' ? v : '' }
  if (!specs.length) return null
  return (
    <div className="space-y-3" data-testid="agent-parameter-form">
      {fields.length > 0 && <WorkflowInputFields fields={fields} values={scalar} errors={errors} onChange={onChange} idPrefix={idPrefix} />}
      {fileSpecs.map((s) => (
        <FilePicker key={s.name} spec={s} id={`${idPrefix}-${s.name}`} files={Array.isArray(values[s.name]) ? values[s.name] as InlineFileValue[] : []}
          error={errors.find((e) => e.field === s.name)?.message} onChange={(files) => onChange(s.name, files)} />
      ))}
    </div>
  )
}

function FilePicker({ spec, id, files, error, onChange }: { spec: AgentParameterSpec; id: string; files: InlineFileValue[]; error?: string; onChange: (files: InlineFileValue[]) => void }) {
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const helpId = useId()
  const multiple = spec.type === 'files'
  return (
    <div data-input-type="file">
      <label htmlFor={id} className="mb-1.5 flex items-baseline gap-1 text-ui font-medium text-fg">
        {spec.label || spec.name}
        {spec.required && <span aria-hidden="true" className="text-danger">*</span>}
        <span className="font-mono text-2xs font-normal text-fg-muted">{spec.name}</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-panel px-2 py-1 text-xs text-fg hover:bg-subtle">
          <Upload className="size-3.5" aria-hidden />
          {reading ? 'Reading…' : multiple ? 'Add files' : files.length ? 'Replace file' : 'Choose file'}
          <input id={id} type="file" className="sr-only" multiple={multiple} aria-describedby={spec.description ? helpId : undefined}
            onChange={async (e) => {
              const picked = Array.from(e.target.files ?? [])
              e.target.value = ''
              if (!picked.length) return
              const total = [...files.map((f) => Math.floor(f.content_base64.length * 0.75)), ...picked.map((f) => f.size)].reduce((a, b) => a + b, 0)
              if (total > AGENT_PARAMETER_LIMITS.inlineFileBytes) { setProblem(`Files up to ${AGENT_PARAMETER_LIMITS.inlineFileBytes / 1024 / 1024} MB together`); return }
              setProblem(null); setReading(true)
              try {
                const read = await Promise.all(picked.map(readAsBase64))
                onChange(multiple ? [...files, ...read].slice(0, AGENT_PARAMETER_LIMITS.files) : read.slice(0, 1))
              } catch (err) { setProblem(err instanceof Error ? err.message : 'Could not read the file') } finally { setReading(false) }
            }} />
        </label>
        {files.map((f, i) => (
          <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-2xs text-fg">
            {f.name}
            <button type="button" aria-label={`Remove ${f.name}`} className="text-fg-muted hover:text-fg" onClick={() => onChange(files.filter((_, j) => j !== i))}><X className="size-3" /></button>
          </span>
        ))}
      </div>
      {spec.description && <p id={helpId} className="mt-1 text-xs text-fg-muted">{spec.description}</p>}
      {(error || problem) && <p role="alert" className="mt-1 text-xs text-danger">{problem ?? error}</p>}
    </div>
  )
}
