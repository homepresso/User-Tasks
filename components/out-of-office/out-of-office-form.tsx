"use client"

import { useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DateTimePicker } from "@/components/ui/date-time-picker"
import { Field } from "@/components/ui/field"
import { InlineNotice } from "@/components/ui/inline-notice"
import { SearchableOptionPicker } from "@/components/ui/searchable-option-picker"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useQueueRuleOptions } from "@/components/settings/queue-rules-editor"
import { useRefreshOutOfOffice } from "@/hooks/use-out-of-office"
import { OOO_MESSAGE_MAX } from "@/lib/tasks/delegation"
import type { OutOfOfficeView } from "@/lib/services/delegations"
import { toast } from "@/lib/toast"

/**
 * The out-of-office essentials (the quick dialog on Home / My tasks and the
 * top of the out-of-office page): on / off, dates (optional: from now / until
 * turned off), the message others see, and the delegate who gets every task
 * meanwhile (with "move my open tasks too" and "give back untouched tasks").
 */

/** ISO → the date-time picker's local "YYYY-MM-DDTHH:mm" (and back). */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
export function fromLocalInput(value: string): string | null {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function usePeopleOptions(excludeId?: string | null) {
  const options = useQueueRuleOptions()
  return useMemo(() => options.people.filter((p) => p.id !== excludeId).map((p) => ({ value: p.id, label: p.label })), [options.people, excludeId])
}

export function OutOfOfficeForm({ view, onSaved, compact = false }: { view: OutOfOfficeView; onSaved?: (view: OutOfOfficeView) => void; compact?: boolean }) {
  const refresh = useRefreshOutOfOffice()
  const people = usePeopleOptions(view.user.id)
  const [enabled, setEnabled] = useState(view.enabled)
  const [startsAt, setStartsAt] = useState(toLocalInput(view.starts_at))
  const [endsAt, setEndsAt] = useState(toLocalInput(view.ends_at))
  const [message, setMessage] = useState(view.message ?? "")
  const [delegateId, setDelegateId] = useState(view.delegate?.id ?? "")
  const main = view.delegations.find((d) => d.id === view.delegate_delegation_id) ?? null
  const [includeExisting, setIncludeExisting] = useState(main?.include_existing ?? true)
  const [returnOnEnd, setReturnOnEnd] = useState(main?.return_on_end ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setEnabled(view.enabled); setStartsAt(toLocalInput(view.starts_at)); setEndsAt(toLocalInput(view.ends_at))
    setMessage(view.message ?? ""); setDelegateId(view.delegate?.id ?? "")
  }, [view])

  const self = view.basis === "self"
  const who = self ? "you" : (view.user.display_name || view.user.email || "this person")

  async function save(nextEnabled = enabled) {
    setSaving(true)
    setError(null)
    const { setOutOfOfficeAction } = await import("@/app/actions/delegations")
    const result = await setOutOfOfficeAction({
      user_id: self ? null : view.user.id,
      enabled: nextEnabled,
      starts_at: fromLocalInput(startsAt),
      ends_at: fromLocalInput(endsAt),
      message: message.trim() || null,
      delegate_id: delegateId || null,
      include_existing: includeExisting,
      return_on_end: returnOnEnd,
    })
    setSaving(false)
    if (!result.ok) { setError(result.error); return }
    refresh()
    const sync = result.data.sync
    const moved = sync?.moved ? ` ${sync.moved} open task${sync.moved === 1 ? "" : "s"} moved.` : ""
    const returned = sync?.returned ? ` ${sync.returned} task${sync.returned === 1 ? "" : "s"} came back.` : ""
    toast({ tone: "success", title: result.data.active ? `Out of office is on${self ? "" : ` for ${who}`}` : result.data.enabled ? "Out of office is scheduled" : "Out of office is off", body: `${moved}${returned}`.trim() || null })
    onSaved?.(result.data)
  }

  if (view.migration_pending) {
    return <InlineNotice tone="warning">Out of office needs a database update (migration 20270208100000). Ask your administrator to apply it.</InlineNotice>
  }

  return (
    <div className="space-y-4" data-out-of-office-form>
      <Switch checked={enabled} onCheckedChange={setEnabled} data-out-of-office-toggle
        label={<span className="text-ui font-medium text-fg">{self ? "I'm out of office" : `${who} is out of office`}</span>} />
      <div className={compact ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
        <Field label="From" optional description="Empty: from now.">
          <DateTimePicker value={startsAt} onChange={setStartsAt} aria-label="Out of office from" placeholder="Now" />
        </Field>
        <Field label="Until" optional description="Empty: until turned off.">
          <DateTimePicker value={endsAt} onChange={setEndsAt} aria-label="Out of office until" placeholder="Until turned off" />
        </Field>
      </div>
      <Field label="Message" optional description={self ? "Shown to people who assign tasks or look at your tasks." : "Shown to people who assign them tasks or look at their tasks."}>
        <Textarea value={message} maxLength={OOO_MESSAGE_MAX} rows={compact ? 2 : 3} onChange={(e) => setMessage(e.target.value)} aria-label="Out of office message"
          placeholder="On leave until Monday; for urgent requests contact …" />
      </Field>
      <Field label="Send tasks to" optional description={self ? "Gets every new task meant for you while you're away (routing rules below can send some tasks to someone else). They become the assignee; you can still view the task." : `Gets every new task meant for ${who} while they're away (routing rules can send some tasks to someone else). They become the assignee; ${who} can still view the task.`}>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <SearchableOptionPicker options={people} value={delegateId} onChange={setDelegateId} placeholder={self ? "Nobody (tasks stay with you)" : "Nobody (tasks stay with them)"} searchPlaceholder="Search people" />
          </div>
          {delegateId && <Button variant="ghost" size="sm" onClick={() => setDelegateId("")}>Clear</Button>}
        </div>
      </Field>
      {main && !main.enabled && main.disabled_reason && (
        <InlineNotice tone="warning" data-out-of-office-delegate-disabled>
          Your delegate {main.delegate.display_name || main.delegate.email || ""} was switched off{main.disabled_at ? ` on ${new Date(main.disabled_at).toLocaleDateString()}` : ""}: {main.disabled_reason}. Tasks stay with {self ? "you" : who} until you choose someone else.
        </InlineNotice>
      )}
      {delegateId && (
        <div className="space-y-1.5">
          <Checkbox checked={includeExisting} onChange={(e) => setIncludeExisting(e.target.checked)} label={self ? "Move my open tasks too" : "Move their open tasks too"} description={self ? "Open tasks assigned only to you move when out of office starts." : `Open tasks assigned only to ${who} move when out of office starts.`} />
          <Checkbox checked={returnOnEnd} onChange={(e) => setReturnOnEnd(e.target.checked)} label={self ? "Give back untouched tasks when I'm back" : "Give back untouched tasks when they're back"} description={self ? "Tasks the delegate hasn't started come back to you; started ones stay with them." : `Tasks the delegate hasn't started go back to ${who}; started ones stay with the delegate.`} />
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" loading={saving} onClick={() => void save()} data-out-of-office-save>Save</Button>
        {view.enabled && (
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => { setEnabled(false); void save(false) }} data-out-of-office-turn-off>Turn off</Button>
        )}
      </div>
    </div>
  )
}
