"use client"

import { replyInBackground } from "@/lib/apps/conversation-reply"
import { Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import type { ConversationReply, ReplyAction } from "@/lib/apps/schema"
import { ObjectPicker } from "./object-picker"
import { ConditionRows } from "./condition-rows"

/**
 * The conversation widget's "Reply box" settings (conversation.reply):
 * what Send does (a workflow with inputs, or a data table row), the input
 * mapping with the reply tokens, the box (text / rich text, limit, files,
 * Enter to send), up to 3 extra send actions, show / disable conditions and
 * what happens after. failed_when and result_variables are set in the app
 * spec and kept here.
 */

const PLACEHOLDER = "00000000-0000-4000-8000-000000000000"
const TOKENS = [
  { token: "{{reply.text}}", label: "Reply text" },
  { token: "{{reply.html}}", label: "Reply HTML" },
  { token: "{{reply.files}}", label: "Files" },
  { token: "{{sys.user.email}}", label: "My email" },
  { token: "{{sys.user.name}}", label: "My name" },
]

export function newReply(): ConversationReply {
  return { enabled: true, input: "text", send_on_enter: true, optimistic: true, action: { kind: "start_workflow", workflow_id: PLACEHOLDER, inputs: { message: "{{reply.text}}" } } }
}

const linesOf = (m: Record<string, string>) => Object.entries(m).map(([k, v]) => `${k}=${v}`).join("\n")
const parseLines = (text: string) => Object.fromEntries(text.split("\n").map((l) => { const i = l.indexOf("="); return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : null }).filter((x): x is [string, string] => !!x && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(x[0])))

/** One way to send: a workflow (picker + inputs) or a data table row (picker + values). */
function ReplyActionEditor({ app, action, onChange, label }: { app: string; action: ReplyAction; onChange: (a: ReplyAction) => void; label: string }) {
  const map = action.kind === "start_workflow" ? action.inputs : action.values
  const setMap = (m: Record<string, string>) => onChange(action.kind === "start_workflow" ? { ...action, inputs: m } : { ...action, values: m })
  return (
    <div className="space-y-1" data-reply-action-editor>
      <Select size="sm" aria-label={`${label}: does`} value={action.kind} onChange={(e) => onChange(e.target.value === "table_create" ? { kind: "table_create", table_id: PLACEHOLDER, values: map } : { kind: "start_workflow", workflow_id: PLACEHOLDER, inputs: map })}
        options={[{ value: "start_workflow", label: "Start a workflow" }, { value: "table_create", label: "Add a data table row" }]} />
      {action.kind === "start_workflow"
        ? <ObjectPicker app={app} kind="workflow" label="Workflow" value={/^0{8}-/.test(action.workflow_id) ? null : action.workflow_id} onChange={(v) => onChange({ ...action, workflow_id: v ?? PLACEHOLDER })} placeholder="Search workflows…" />
        : <ObjectPicker app={app} kind="table" label="Data table" value={/^0{8}-/.test(action.table_id) ? null : action.table_id} onChange={(v) => onChange({ ...action, table_id: v ?? PLACEHOLDER })} placeholder="Search data tables…" />}
      <Textarea rows={3} aria-label={`${label}: ${action.kind === "start_workflow" ? "inputs" : "column values"} (one per line: name=value)`} className="font-mono text-xs" placeholder={"ticket_id={{filter.ticket}}\nreply_text={{reply.text}}"}
        value={linesOf(map)} onChange={(e) => setMap(parseLines(e.target.value))} />
      <div className="flex flex-wrap gap-1">
        {TOKENS.map((t) => (
          <button key={t.token} type="button" title={t.token} className="rounded-full border border-border px-2 py-0.5 text-2xs text-fg-muted hover:bg-subtle"
            onClick={() => { const name = action.kind === "start_workflow" ? (t.token.includes("files") ? "attachments" : "message") : "message"; setMap({ ...map, [map[name] ? `${name}_${Object.keys(map).length}` : name]: t.token }) }} data-reply-token={t.token}>+ {t.label}</button>
        ))}
      </div>
    </div>
  )
}

export function ConversationReplyEditor({ app, value, onChange }: { app: string; value: ConversationReply | null | undefined; onChange: (v: ConversationReply | null) => void }) {
  const r = value ?? null
  const put = (patch: Partial<ConversationReply>) => r && onChange({ ...r, ...patch })
  const extras = r?.extra_actions ?? []
  const setExtra = (i: number, patch: Partial<NonNullable<ConversationReply["extra_actions"]>[number]>) => put({ extra_actions: extras.map((x, j) => (j === i ? { ...x, ...patch } : x)) })
  return (
    <fieldset className="space-y-2 rounded-md border border-border p-2" data-reply-box-editor>
      <legend className="px-1 text-ui font-medium text-fg">Reply box</legend>
      <Switch checked={!!r && r.enabled !== false} onCheckedChange={(on) => onChange(on ? (r ? { ...r, enabled: true } : newReply()) : null)} label="Write and reply at the bottom of the conversation" />
      {r && r.enabled !== false && (
        <>
          <p className="text-2xs text-fg-muted">Contributors and editors can send (as with a Buttons widget’s workflow button); the server runs only what is saved here. Values: {"{{reply.text}}"}, {"{{reply.html}}"}, {"{{reply.files}}"}, {"{{filter.x}}"}, {"{{var.x}}"}, {"{{sys.user.*}}"}.</p>
          <ReplyActionEditor app={app} label="Send" action={r.action} onChange={(action) => put({ action })} />
          <div className="grid grid-cols-2 gap-1">
            <Input size="sm" aria-label="Send label" value={r.send_label ?? ""} placeholder="Send" maxLength={40} onChange={(e) => put({ send_label: e.target.value || null })} />
            <Input size="sm" aria-label="Placeholder" value={r.placeholder ?? ""} placeholder="Write a reply…" maxLength={120} onChange={(e) => put({ placeholder: e.target.value || null })} />
            <Select size="sm" aria-label="Box" value={r.input ?? "text"} onChange={(e) => put({ input: e.target.value as "text" | "rich_text" })} options={[{ value: "text", label: "Plain text" }, { value: "rich_text", label: "Rich text" }]} />
            <Input size="sm" type="number" min={1} max={20000} aria-label="Most characters" placeholder="Most characters" value={r.max_length ?? ""} onChange={(e) => { const n = Math.floor(Number(e.target.value)); put({ max_length: n > 0 ? Math.min(n, 20000) : undefined }) }} />
          </div>
          <Switch checked={r.send_on_enter !== false} onCheckedChange={(v) => put({ send_on_enter: v })} label="Enter sends (Shift+Enter: new line)" />
          <Switch checked={!!r.show_counter} onCheckedChange={(v) => put({ show_counter: v || undefined })} label="Always show the character counter" />
          <Switch checked={r.optimistic !== false} onCheckedChange={(v) => put({ optimistic: v })} label="Show the message at once as “Sending…”" />
          <Switch checked={replyInBackground(r)} onCheckedChange={(v) => put({ run: v ? "background" : "wait" })} label="Free the box at once (the run finishes in the background)" />
          {r.action.kind === "start_workflow" && (
            <div className="grid grid-cols-[1fr_auto] items-center gap-1">
              <Input size="sm" aria-label="Attachments input of the workflow" value={r.attachments?.input ?? ""} placeholder="Files: the workflow’s Attachments input (empty: none)" maxLength={40}
                onChange={(e) => { const name = e.target.value.trim(); put({ attachments: /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name) ? { ...(r.attachments ?? {}), input: name } : null }) }} />
              {r.attachments && <Input size="sm" type="number" min={1} max={50} aria-label="Most files" className="w-24" placeholder="Files" value={r.attachments.max_files ?? ""} onChange={(e) => { const n = Math.floor(Number(e.target.value)); put({ attachments: { ...r.attachments!, max_files: n > 0 ? Math.min(n, 50) : undefined } }) }} />}
            </div>
          )}
          <Input size="sm" aria-label="Success message" value={r.success_message ?? ""} placeholder="Success message (optional; the reply appearing is the confirmation)" maxLength={200} onChange={(e) => put({ success_message: e.target.value || null })} />
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-fg">More ways to send</span>
            {extras.map((x, i) => (
              <details key={i} className="rounded-md border border-border-subtle p-2" open={!x.label}>
                <summary className="cursor-pointer text-xs font-medium text-fg">{x.label || "Action"}</summary>
                <div className="mt-1.5 space-y-1.5">
                  <div className="grid grid-cols-[1fr_auto] gap-1">
                    <Input size="sm" aria-label="Label" value={x.label} maxLength={40} onChange={(e) => setExtra(i, { label: e.target.value })} />
                    <IconButton size="sm" label="Remove this action" icon={<Trash2 />} onClick={() => { const next = extras.filter((_, j) => j !== i); put({ extra_actions: next.length ? next : undefined }) }} />
                  </div>
                  <ReplyActionEditor app={app} label={x.label || "Action"} action={x.action} onChange={(action) => setExtra(i, { action })} />
                  <Input size="sm" aria-label="Success message" value={x.success_message ?? ""} placeholder="Success message (optional)" maxLength={200} onChange={(e) => setExtra(i, { success_message: e.target.value || null })} />
                  <ConditionRows label="Offer only when" value={x.show_if as never} onChange={(v) => setExtra(i, { show_if: v as never })} />
                </div>
              </details>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="ghost" leadingIcon={<Plus />} disabled={extras.length >= 3} onClick={() => put({ extra_actions: [...extras, { label: "Reply and resolve", action: { ...r.action } }] })}>Add an action</Button>
              {extras.length > 0 && <Select size="sm" aria-label="Show them" value={r.extra_display ?? "menu"} onChange={(e) => put({ extra_display: e.target.value as "menu" | "buttons" })} options={[{ value: "menu", label: "In Send’s menu" }, { value: "buttons", label: "As buttons beside Send" }]} />}
            </div>
          </div>
          <ConditionRows label="Show the reply box only when" value={r.show_if as never} onChange={(v) => put({ show_if: v as never })} />
          <ConditionRows label="Read-only when" value={r.disable_if as never} onChange={(v) => put({ disable_if: v as never })} />
          {r.disable_if && <Input size="sm" aria-label="Read-only reason" value={r.disable_if_reason ?? ""} placeholder="Why (e.g. This ticket is closed)" maxLength={160} onChange={(e) => put({ disable_if_reason: e.target.value || null })} />}
          <div className="grid grid-cols-2 gap-1">
            <Input size="sm" aria-label="Failure message" value={r.on_result?.failure_message ?? ""} placeholder="Not sent: … (default)" maxLength={400} onChange={(e) => put({ on_result: { ...(r.on_result ?? {}), failure_message: e.target.value || null } })} />
            <Select size="sm" aria-label="After it is sent, refresh" value={r.on_result?.refresh ?? "widget"} onChange={(e) => put({ on_result: { ...(r.on_result ?? {}), refresh: e.target.value as "widget" | "page" | "none" } })}
              options={[{ value: "widget", label: "Refresh this conversation" }, { value: "page", label: "Refresh the whole page" }, { value: "none", label: "Refresh nothing" }]} />
          </div>
        </>
      )}
    </fieldset>
  )
}
