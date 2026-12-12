"use client"

import { useQuery } from "@tanstack/react-query"
import { Plus, X } from "lucide-react"
import { VariableInput } from "@/components/automations/variable-input"
import { AutocompleteSelect } from "@/components/ui/autocomplete-select"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { serverQuery } from "@/lib/server-read"
import {
  TASK_ACTION_IF_NONE, TASK_ACTION_IF_NONE_LABELS, TASK_ACTION_OPERATIONS, TASK_ACTION_OPERATION_LABELS, DEFAULT_NONE_MESSAGE,
  taskActionProblems, type TaskActionConfig, type TaskActionTarget,
} from "@/lib/tasks/task-action-config"

/**
 * The "Workflow task" action builder, shared by app rules, app buttons / row
 * actions and form bar buttons (lib/tasks/task-action-config.ts):
 *
 *   What      complete (outcome) · claim · reassign — and, where the host
 *             offers it, "Start a workflow" (one Workflow picker)
 *   Which     the workflow + step, and the record's run variable (e.g.
 *             ticket_id = {{filter.ticket}}) — or a task id from a value
 *   Values    the step's outcomes and declared fields, each mapped from a
 *             value source (record fields, form fields, page variables,
 *             filters, static text) with the host's {x} picker
 *   None      no open task: message / ignore / fail
 *
 * Values are templates, so the host passes its own value sources as
 * `placeholders` (apps: scopePlaceholders — params, variables, filters, the
 * clicked row; forms: the form's fields).
 */

type Placeholder = { name: string; group: string; label?: string }
type Step = { id: string; label: string; outcomes: string[]; fields: Array<{ key: string; label: string; type: string; required: boolean; options?: string[] }> }

const EMPTY_ID = "00000000-0000-4000-8000-000000000000"
const L = ({ children }: { children: React.ReactNode }) => <span className="block text-2xs font-medium text-fg-muted">{children}</span>

export const START_WORKFLOW_OPERATION = "start_workflow"

export function WorkflowTaskActionEditor({ value, onChange, placeholders, recordHint = "{{filter.ticket}}", onStartWorkflow, label = "Workflow task" }: {
  value: TaskActionConfig
  onChange: (next: TaskActionConfig) => void
  placeholders: Placeholder[]
  /** An example record value for this host (apps: {{filter.ticket}} / {{row.id}}; forms: {{ticket_id}}). */
  recordHint?: string
  /** Offer "Start a workflow" in the operation picker (the host switches the action). */
  onStartWorkflow?: () => void
  label?: string
}) {
  const workflows = useQuery({ queryKey: ["workflow-task-action", "workflows"], staleTime: 60_000, queryFn: async () => ((await serverQuery("automations.workflowOptions")) ?? []) as Array<{ id: string; name: string; is_active: boolean | null }> })
  const workflowId = value.target.workflow_id && value.target.workflow_id !== EMPTY_ID ? value.target.workflow_id : null
  const steps = useQuery({
    queryKey: ["workflow-task-action", "steps", workflowId], enabled: !!workflowId, staleTime: 60_000,
    queryFn: async () => (await serverQuery("automations.workflowTaskSteps", { id: workflowId! })) as { steps: Step[]; variables: string[] },
  })
  const set = (patch: Partial<TaskActionConfig>) => onChange({ ...value, ...patch })
  const setTarget = (patch: Partial<TaskActionTarget>) => onChange({ ...value, target: { ...value.target, ...patch } as TaskActionTarget })
  const step = steps.data?.steps.find((s) => s.id === value.target.step) ?? (steps.data?.steps.length === 1 ? steps.data.steps[0] : undefined)
  const values = value.values ?? {}
  const mappedKeys = Object.keys(values)
  const unmappedFields = (step?.fields ?? []).filter((f) => !(f.key in values))
  const problems = taskActionProblems(value)
  const tplInput = (aria: string, v: string | null | undefined, onSet: (v: string) => void, placeholder?: string) => (
    <div data-template-input={aria}><VariableInput ariaLabel={aria} value={v ?? ""} extraVariables={placeholders} placeholder={placeholder ?? "A value, or {x} to pick one"} onChange={onSet} /></div>
  )

  return (
    <div className="space-y-2" data-workflow-task-action>
      <div className="space-y-1">
        <L>{label}: what to do</L>
        <Select size="sm" aria-label="What to do" value={value.operation}
          onChange={(e) => { if (e.target.value === START_WORKFLOW_OPERATION) onStartWorkflow?.(); else set({ operation: e.target.value as TaskActionConfig["operation"] }) }}
          options={[...(onStartWorkflow ? [{ value: START_WORKFLOW_OPERATION, label: "Start a workflow" }] : []), ...TASK_ACTION_OPERATIONS.map((o) => ({ value: o, label: TASK_ACTION_OPERATION_LABELS[o] }))]} />
      </div>

      <div className="space-y-1 rounded-md border border-border p-1.5" data-task-target>
        <L>Which task</L>
        <Select size="sm" aria-label="Find the task by" value={value.target.by}
          onChange={(e) => onChange({ ...value, target: e.target.value === "task_id"
            ? { by: "task_id", task_id: "", workflow_id: workflowId, step: value.target.step ?? null }
            : { by: "record", workflow_id: workflowId ?? EMPTY_ID, step: value.target.step ?? null, variable: "ticket_id", value: "" } })}
          options={[{ value: "record", label: "The open task of this record's workflow run" }, { value: "task_id", label: "A task id (from a task list, a variable…)" }]} />
        <AutocompleteSelect value={workflowId ?? ""} placeholder={value.target.by === "task_id" ? "Any workflow (optional check)" : "Choose the workflow…"} clearable={value.target.by === "task_id"}
          options={(workflows.data ?? []).map((w) => ({ value: String(w.id), label: String(w.name), hint: w.is_active ? undefined : "inactive" }))}
          onChange={(v) => setTarget({ workflow_id: (v || (value.target.by === "record" ? EMPTY_ID : null)) as string, step: null })} />
        {workflowId && (
          <Select size="sm" aria-label="Step" value={value.target.step ?? ""} onChange={(e) => setTarget({ step: e.target.value || null })}
            options={[{ value: "", label: "Any User Task step" }, ...(steps.data?.steps ?? []).map((s) => ({ value: s.id, label: s.label }))]} />
        )}
        {value.target.by === "record" ? (
          <div className="grid grid-cols-[9rem_1fr] items-start gap-1">
            {steps.data?.variables.length
              ? <Select size="sm" aria-label="Run variable" value={value.target.variable} onChange={(e) => setTarget({ variable: e.target.value })}
                  options={[...(steps.data.variables.includes(value.target.variable) ? [] : [{ value: value.target.variable, label: value.target.variable }]), ...steps.data.variables.map((v) => ({ value: v, label: v })), { value: "row_id", label: "row_id (data table trigger)" }].filter((o, i, all) => all.findIndex((x) => x.value === o.value) === i)} />
              : <Input size="sm" aria-label="Run variable" value={value.target.variable} placeholder="ticket_id" onChange={(e) => setTarget({ variable: e.target.value.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64) })} />}
            {tplInput("equals (this record)", value.target.value, (v) => setTarget({ value: v }), recordHint)}
          </div>
        ) : tplInput("Task id", value.target.task_id, (v) => setTarget({ task_id: v }), "{{event.row.id}}")}
        {value.target.by === "record" && <p className="text-2xs text-fg-muted">The run started for this record carries it in a variable (e.g. the start input ticket_id; a data table trigger sets row_id). Of several open tasks, the viewer&apos;s own is acted on first, then their team&apos;s.</p>}
      </div>

      {value.operation === "complete" && (
        <div className="space-y-1" data-task-complete>
          <L>Outcome</L>
          {tplInput("Outcome value", value.outcome, (v) => set({ outcome: v }), "Approve, Close… or {x}")}
          {step?.outcomes.length ? (
            <div className="flex flex-wrap gap-1" data-task-outcomes>
              {step.outcomes.map((o) => (
                <button key={o} type="button" aria-pressed={value.outcome === o} onClick={() => set({ outcome: o })}
                  className={`rounded border px-1.5 py-0.5 text-2xs ${value.outcome === o ? "border-primary bg-primary/10 text-primary-text" : "border-border text-fg-muted"}`}>{o}</button>
              ))}
            </div>
          ) : null}
          {step?.outcomes.length && value.outcome && !value.outcome.includes("{{") && !step.outcomes.includes(value.outcome) ? <p role="alert" className="text-2xs text-danger">“{value.outcome}” is not an outcome of this step: the server refuses it.</p> : null}
          <L>Comment (the outcome note)</L>
          {tplInput("Comment", value.comment, (v) => set({ comment: v || null }), "Closed from the app by {{sys.user.name}}")}
          <L>Task fields{step ? ` of “${step.label}”` : ""}</L>
          <div className="space-y-1" data-task-values>
            {mappedKeys.map((k) => {
              const f = step?.fields.find((x) => x.key === k)
              return (
                <div key={k} className="grid grid-cols-[9rem_1fr_auto] items-start gap-1">
                  <span className="truncate pt-1 font-mono text-2xs" title={f ? `${f.label} (${f.type})` : k}>{f ? f.label : k}{f?.required ? " *" : ""}{!f && step ? " ?" : ""}</span>
                  {tplInput(`Value for ${k}`, values[k], (v) => set({ values: { ...values, [k]: v } }), f?.options?.length ? f.options.slice(0, 3).join(" / ") : undefined)}
                  <IconButton size="sm" label={`Don't map ${k}`} icon={<X />} onClick={() => { const next = { ...values }; delete next[k]; set({ values: next }) }} />
                </div>
              )
            })}
            {step && unmappedFields.length > 0 && (
              <Select size="sm" aria-label="Map a task field" value="" onChange={(e) => { if (e.target.value) set({ values: { ...values, [e.target.value]: "" } }) }}
                options={[{ value: "", label: "+ Map a task field…" }, ...unmappedFields.map((f) => ({ value: f.key, label: `${f.label}${f.required ? " (required)" : ""} — ${f.type}` }))]} />
            )}
            {!step && (
              <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => set({ values: { ...values, [`field${mappedKeys.length + 1}`]: "" } })}><Plus size={11} /> Task field (choose a step to pick from its fields)</button>
            )}
            {mappedKeys.some((k) => step && !step.fields.some((f) => f.key === k)) && <p role="alert" className="text-2xs text-danger">Fields marked ? are not fields of this step: the server refuses them.</p>}
          </div>
          <Switch checked={value.claim_first === true} onCheckedChange={(v) => set({ claim_first: v || undefined })} label="Claim an unassigned team task first (it becomes the person’s)" />
          <Switch checked={value.on_behalf === true} onCheckedChange={(v) => set({ on_behalf: v || undefined })} label="Managers may act on behalf of the assignee (recorded, needs a note)" />
          {value.on_behalf && tplInput("On-behalf note", value.on_behalf_note, (v) => set({ on_behalf_note: v || null }), "Closed by the support lead from the ticket")}
        </div>
      )}
      {value.operation === "reassign" && (
        <div className="space-y-1">
          <L>Give it to (a user id or email)</L>
          {tplInput("Assign to", value.assign_to, (v) => set({ assign_to: v || null }), "{{var.new_owner}} or someone@example.com")}
          <L>Reason</L>
          {tplInput("Reason", value.comment, (v) => set({ comment: v || null }))}
        </div>
      )}
      {value.operation === "claim" && <p className="text-2xs text-fg-muted">The person must be a member of the task&apos;s team (or group). Claiming takes it out of the team queue.</p>}

      <div className="grid grid-cols-2 gap-1">
        <Select size="sm" aria-label="If no open task matches" value={value.if_none ?? "message"} onChange={(e) => set({ if_none: e.target.value as TaskActionConfig["if_none"] })}
          options={TASK_ACTION_IF_NONE.map((m) => ({ value: m, label: `No open task: ${TASK_ACTION_IF_NONE_LABELS[m].toLowerCase()}` }))} />
        {(value.if_none ?? "message") !== "ignore" && <Input size="sm" aria-label="No task message" value={value.none_message ?? ""} placeholder={DEFAULT_NONE_MESSAGE} maxLength={200} onChange={(e) => set({ none_message: e.target.value || null })} />}
      </div>
      <p className="text-2xs text-fg-muted">Runs on the server as the person who clicks: only someone who may action the task (its assignee or team, or a manager on behalf) can — the app or form lends no rights. Values are checked against the task&apos;s own fields.</p>
      {problems.length > 0 && <ul className="list-disc pl-4 text-2xs text-warning" data-task-action-problems>{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </div>
  )
}
