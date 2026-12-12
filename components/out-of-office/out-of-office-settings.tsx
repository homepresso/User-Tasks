"use client"

import { useMemo, useState } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react"
import { PageHeader } from "@/components/ui/page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardHeader, CardBody } from "@/components/ui/card"
import { DateTimePicker } from "@/components/ui/date-time-picker"
import { Field } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { SearchableOptionPicker } from "@/components/ui/searchable-option-picker"
import { Select } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ConditionRow, useQueueRuleOptions } from "@/components/settings/queue-rules-editor"
import { untilLabel, useOutOfOffice, useRefreshOutOfOffice } from "@/hooks/use-out-of-office"
import { unwrapAction } from "@/lib/action-result"
import { MAX_DELEGATIONS_PER_PERSON } from "@/lib/tasks/delegation"
import { MAX_RULE_CONDITIONS, type QueueCondition } from "@/lib/tasks/queue-rules"
import type { DelegationView, OutOfOfficeView, PersonRef } from "@/lib/services/delegations"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { fromLocalInput, OutOfOfficeForm, toLocalInput, usePeopleOptions } from "./out-of-office-form"

/**
 * Settings → Out of office (also from the avatar menu): turn out of office on
 * or off with dates, a message and the delegate who gets every task; routing
 * rules ("tasks from workflow X go to Y", the queue-rule conditions) and
 * other delegations (between dates or permanently), tried in order — rules
 * with conditions first, the delegate last; and what others delegated to you.
 * Managers can manage the people below them in the reporting lines, admins
 * (Manage others' delegations and out of office) anyone: ?user=<id>.
 */

const STATUS_LABEL: Record<DelegationView["status"], string> = {
  active: "Active", scheduled: "Scheduled", waiting_for_out_of_office: "While out of office", ended: "Ended", disabled: "Off",
}
const STATUS_TONE: Record<DelegationView["status"], "success" | "info" | "neutral" | "warning"> = {
  active: "success", scheduled: "info", waiting_for_out_of_office: "neutral", ended: "neutral", disabled: "neutral",
}

const personName = (p: PersonRef | null | undefined) => p?.display_name || p?.email || "Someone"

type When = "out_of_office" | "window" | "permanent"

interface Draft {
  id: string | null
  delegate_id: string
  when: When
  starts_at: string
  ends_at: string
  every: boolean
  match: "all" | "any"
  conditions: QueueCondition[]
  enabled: boolean
}

function draftOf(d: DelegationView | null): Draft {
  if (!d) return { id: null, delegate_id: "", when: "out_of_office", starts_at: "", ends_at: "", every: false, match: "all", conditions: [{ field: "workflow", op: "is", value: [] }], enabled: true }
  return {
    id: d.id, delegate_id: d.delegate_id, when: d.applies === "out_of_office" ? "out_of_office" : d.ends_at || d.starts_at ? "window" : "permanent",
    starts_at: toLocalInput(d.starts_at), ends_at: toLocalInput(d.ends_at), every: !d.conditions.length, match: d.match,
    conditions: d.conditions.length ? d.conditions : [{ field: "workflow", op: "is", value: [] }], enabled: d.enabled,
  }
}

function RuleEditor({ view, rule, index, count, onMove, onDone }: {
  view: OutOfOfficeView; rule: DelegationView | null; index: number; count: number
  onMove?: (delta: number) => void; onDone: () => void
}) {
  const options = useQueueRuleOptions()
  const people = usePeopleOptions(view.user.id)
  const [draft, setDraft] = useState<Draft>(() => draftOf(rule))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const label = rule ? `Rule ${index + 1}` : "New rule"
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setError(null) }
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(rule))

  async function save() {
    if (!draft.delegate_id) { setError("Choose who gets the tasks."); return }
    setSaving(true)
    const body = {
      delegate_id: draft.delegate_id,
      applies: draft.when === "out_of_office" ? "out_of_office" : "window",
      starts_at: draft.when === "window" ? fromLocalInput(draft.starts_at) : null,
      ends_at: draft.when === "window" ? fromLocalInput(draft.ends_at) : null,
      match: draft.match,
      conditions: draft.every ? [] : draft.conditions,
      enabled: draft.enabled,
    }
    const actions = await import("@/app/actions/delegations")
    const result = draft.id
      ? await actions.updateDelegationAction(draft.id, body)
      : await actions.createDelegationAction({ ...body, delegator_id: view.basis === "self" ? null : view.user.id })
    setSaving(false)
    if (!result.ok) { setError(result.error); return }
    toast({ tone: "success", title: draft.id ? "Rule saved" : "Rule added" })
    onDone()
  }

  async function remove() {
    if (!draft.id) { onDone(); return }
    setSaving(true)
    const { deleteDelegationAction } = await import("@/app/actions/delegations")
    const result = await deleteDelegationAction(draft.id)
    setSaving(false)
    if (!result.ok) { setError(result.error); return }
    toast({ tone: "success", title: "Rule deleted", body: result.data.returned ? `${result.data.returned} untouched task${result.data.returned === 1 ? "" : "s"} came back.` : null })
    onDone()
  }

  return (
    <Card padding="sm" className={cn("space-y-3", !draft.enabled && "opacity-75")} data-delegation-rule={rule?.id ?? "new"}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-fg-muted">{label}</span>
        {rule && <Badge tone={STATUS_TONE[rule.status]}>{STATUS_LABEL[rule.status]}</Badge>}
        {rule && rule.moved_open > 0 && <span className="text-xs text-fg-muted">{rule.moved_open} moved task{rule.moved_open === 1 ? "" : "s"} still with them</span>}
        <Switch size="sm" checked={draft.enabled} onCheckedChange={(on) => set({ enabled: on })} aria-label={`${label} on`}
          label={<span className="text-xs text-fg-muted">{draft.enabled ? "On" : "Off"}</span>} />
        <span className="ml-auto flex items-center gap-0.5">
          {onMove && <IconButton size="sm" label={`Move ${label} up`} icon={<ArrowUp />} disabled={index === 0} onClick={() => onMove(-1)} />}
          {onMove && <IconButton size="sm" label={`Move ${label} down`} icon={<ArrowDown />} disabled={index >= count - 1} onClick={() => onMove(1)} />}
          <IconButton size="sm" label={`Delete ${label}`} icon={<Trash2 />} disabled={saving} onClick={() => void remove()} />
        </span>
      </div>
      {rule && !rule.enabled && rule.disabled_reason && (
        <InlineNotice tone="warning" data-delegation-disabled-reason>
          Switched off{rule.disabled_at ? ` on ${new Date(rule.disabled_at).toLocaleDateString()}` : ""}: {rule.disabled_reason}. Choose another person and turn it on again.
        </InlineNotice>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Which tasks">
          <Select size="sm" value={draft.every ? "every" : "matching"} onChange={(e) => set({ every: e.target.value === "every" })}
            options={[{ value: "matching", label: "Tasks matching conditions" }, { value: "every", label: "Every task" }]} aria-label={`${label} which tasks`} />
        </Field>
        <Field label="Go to">
          <SearchableOptionPicker options={people} value={draft.delegate_id} onChange={(v) => set({ delegate_id: v })} placeholder="Choose a person" searchPlaceholder="Search people" />
        </Field>
      </div>
      {!draft.every && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
            When the task matches
            <Select size="sm" wrapperClassName="w-24" value={draft.match} aria-label={`${label} match`}
              onChange={(e) => set({ match: e.target.value as "all" | "any" })} options={[{ value: "all", label: "all" }, { value: "any", label: "any" }]} />
            of:
          </div>
          {draft.conditions.map((cond, ci) => (
            <ConditionRow key={ci} cond={cond} index={ci} ruleLabel={label} options={options}
              onChange={(c) => set({ conditions: draft.conditions.map((x, i) => (i === ci ? c : x)) })}
              onRemove={() => set({ conditions: draft.conditions.filter((_, i) => i !== ci) })} />
          ))}
          <Button size="sm" variant="ghost" leadingIcon={<Plus />} disabled={draft.conditions.length >= MAX_RULE_CONDITIONS}
            onClick={() => set({ conditions: [...draft.conditions, { field: "priority", op: "at_least", value: "high" }] })}>Add condition</Button>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="When">
          <Select size="sm" value={draft.when} onChange={(e) => set({ when: e.target.value as When })} aria-label={`${label} when`}
            options={[{ value: "out_of_office", label: "While out of office" }, { value: "window", label: "Between dates" }, { value: "permanent", label: "Permanently" }]} />
        </Field>
        {draft.when === "window" && <>
          <Field label="From" optional><DateTimePicker value={draft.starts_at} onChange={(v) => set({ starts_at: v })} aria-label={`${label} from`} placeholder="Now" /></Field>
          <Field label="Until" optional><DateTimePicker value={draft.ends_at} onChange={(v) => set({ ends_at: v })} aria-label={`${label} until`} placeholder="No end" /></Field>
        </>}
      </div>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" loading={saving} disabled={!dirty && Boolean(draft.id)} onClick={() => void save()} data-delegation-rule-save>{draft.id ? "Save rule" : "Add rule"}</Button>
        {!draft.id && <Button size="sm" variant="secondary" onClick={onDone}>Cancel</Button>}
      </div>
    </Card>
  )
}

function ManageFor({ userId, onChange }: { userId: string | null; onChange: (id: string | null) => void }) {
  const { data } = useQuery({
    queryKey: ["out-of-office", "scope"],
    queryFn: async () => {
      const { delegationScopeAction } = await import("@/app/actions/delegations")
      return unwrapAction(await delegationScopeAction())
    },
    staleTime: 5 * 60_000,
  })
  const everyone = usePeopleOptions(null)
  if (!data || (!data.admin && !data.reports.length)) return null
  const opts = data.admin
    ? [{ value: "", label: "Me" }, ...everyone]
    : [{ value: "", label: "Me" }, ...data.reports.map((p) => ({ value: p.id, label: personName(p) }))]
  return (
    <div className="flex items-center gap-2" data-out-of-office-manage-for>
      <span className="text-xs text-fg-muted">Manage for</span>
      <div className="w-64"><SearchableOptionPicker options={opts} value={userId ?? ""} onChange={(v) => onChange(v || null)} placeholder="Me" searchPlaceholder={data.admin ? "Search people" : "Search your reports"} /></div>
    </div>
  )
}

export function OutOfOfficeSettings() {
  const search = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const userId = search.get("user") || null
  const { data, isPending, isError, error, refetch } = useOutOfOffice(userId)
  const refresh = useRefreshOutOfOffice()
  const [adding, setAdding] = useState(false)
  const rules = useMemo(() => (data?.delegations ?? []).filter((d) => d.id !== data?.delegate_delegation_id), [data])

  const done = () => { setAdding(false); refresh(); void refetch() }
  async function move(index: number, delta: number) {
    if (!data) return
    const next = [...rules]
    const target = index + delta
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    const { reorderDelegationsAction } = await import("@/app/actions/delegations")
    const ids = [...next.map((d) => d.id), ...(data.delegate_delegation_id ? [data.delegate_delegation_id] : [])]
    const result = await reorderDelegationsAction({ user_id: data.basis === "self" ? null : data.user.id, ids })
    if (!result.ok) toast({ tone: "error", title: "Could not reorder", body: result.error })
    done()
  }

  const setUser = (id: string | null) => {
    const params = new URLSearchParams(search.toString())
    if (id) params.set("user", id)
    else params.delete("user")
    router.replace(`${pathname}${params.size ? `?${params}` : ""}`)
  }

  const someoneElse = data && data.basis !== "self"
  return (
    <div className="space-y-4" data-out-of-office-page>
      <PageHeader title="Out of office"
        description="Turn out of office on or off, choose who gets your tasks while you're away, and add routing rules for particular tasks. Managers can do this for their reports."
        actions={<ManageFor userId={userId} onChange={setUser} />} />
      {isPending && <Skeleton className="h-64 w-full" />}
      {isError && <InlineNotice tone="danger">{(error as Error)?.message || "Out of office couldn't be loaded."}</InlineNotice>}
      {data && <>
        {someoneElse && (
          <InlineNotice tone="info">
            You are managing {personName(data.user)}&apos;s out of office as {data.basis === "manager" ? "their manager" : "an administrator"}. Changes are audited and {personName(data.user)} is notified.
          </InlineNotice>
        )}
        {data.active && (
          <InlineNotice tone="warning" title={`${someoneElse ? `${personName(data.user)} is` : "You're"} out of office ${untilLabel(data.ends_at).replace("you turn", someoneElse ? "it is turned" : "you turn")}`}>
            {data.message ? `“${data.message}”` : "No message."}
          </InlineNotice>
        )}
        <Card padding="none">
          <CardHeader title="Out of office" description={data.set_by && data.set_by.id !== data.user.id ? `Last changed by ${personName(data.set_by)}.` : undefined} />
          <CardBody><OutOfOfficeForm view={data} onSaved={() => void refetch()} /></CardBody>
        </Card>

        {!data.migration_pending && (
          <Card padding="none">
            <CardHeader title="Routing rules and delegations"
              description="Send some tasks to someone else (e.g. tasks from a workflow), or delegate between dates or permanently. Tried in order: rules with conditions first, then every-task rules, then the delegate above. Never to the person who started the workflow, people its task rules exclude, or when the step doesn't allow delegation." />
            <CardBody className="space-y-2">
              {!rules.length && !adding && <p className="text-xs text-fg-muted" data-delegation-rules-empty>No routing rules.</p>}
              {rules.map((rule, index) => (
                <RuleEditor key={`${rule.id}:${rule.position}:${rule.delegate_id}`} view={data} rule={rule} index={index} count={rules.length} onMove={(delta) => void move(index, delta)} onDone={done} />
              ))}
              {adding && <RuleEditor view={data} rule={null} index={rules.length} count={rules.length + 1} onDone={done} />}
              {!adding && (
                <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => setAdding(true)} disabled={data.delegations.length >= MAX_DELEGATIONS_PER_PERSON} data-delegation-rule-add>
                  Add routing rule
                </Button>
              )}
            </CardBody>
          </Card>
        )}

        {data.delegated_to_me.length > 0 && (
          <Card padding="none">
            <CardHeader title={someoneElse ? `Delegated to ${personName(data.user)}` : "Delegated to you"} description="Tasks of these people come to you while their delegation applies." />
            <CardBody>
              <ul className="space-y-1 text-ui" data-delegated-to-me>
                {data.delegated_to_me.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{personName(d.delegator)}</span>
                    <span className="text-fg-muted">{d.conditions.length ? "matching tasks" : "every task"}, {d.applies === "out_of_office" ? "while they're out of office" : d.ends_at ? `until ${new Date(d.ends_at).toLocaleDateString()}` : "permanently"}</span>
                    <Badge tone={STATUS_TONE[d.status]}>{STATUS_LABEL[d.status]}</Badge>
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        )}
      </>}
    </div>
  )
}
