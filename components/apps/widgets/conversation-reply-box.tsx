"use client"

import { useMemo, useState } from "react"
import type { AppWidget, ConversationReply } from "@/lib/apps/schema"
import type { AttachmentFile } from "@/lib/forms/attachments"
import { conditionsMet } from "@/lib/apps/rules"
import { replyAnswers, replyRuleId, replySent, replyTextHtml, replyVariants } from "@/lib/apps/conversation-reply"
import { AttachmentsField, FormAttachmentsProvider } from "@/components/forms/attachments-field"
import { MessageComposer, composerText, type ComposerValue } from "../message-composer"
import { useAppRuntime } from "../runtime"
import { askFresh, type WidgetContext } from "./kit"

/**
 * The conversation widget's reply box (conversation.reply): the reusable
 * MessageComposer wired to the page's governed rule-action path. Send and
 * each extra action raise "reply sent" (index 0–3) with the box's values as
 * the derived rule's prompt answers (lib/apps/conversation-reply.ts) and one
 * idempotency key per send; the server runs only the saved page's action.
 *
 * optimistic: the message shows at once as "Sending…" (onPending) and the
 * box empties; when the run completes the thread is read fresh (past the
 * shared read cache). Not sent (refused, the run failed, failed_when): the
 * draft comes back with the reason (in the background: when the box is
 * still empty — the person may have started another reply).
 *
 * In the background (lib/apps/optimistic.ts; the default while optimistic):
 * the box frees as soon as the run started, so a second reply can follow at
 * once; each stays "Sending…" until its run ended.
 */

export interface PendingReply { id: string; body: string; files: string[] }

const has = (g: unknown) => !!g && Array.isArray((g as { conditions?: unknown[] }).conditions) && (g as { conditions: unknown[] }).conditions.length > 0
const EMPTY: ComposerValue = { text: "", html: "" }

export function ConversationReplyBox({ widget, reply, context, refetch, onPending }: {
  widget: AppWidget
  reply: ConversationReply
  context: WidgetContext
  /** Read the thread again (after the run; askFresh makes it skip the shared read cache). */
  refetch: () => Promise<unknown>
  /** Show a reply as "Sending…" (p), or drop one (null, its id). */
  onPending: (p: PendingReply | null, done?: string) => void
}) {
  const runtime = useAppRuntime()
  const [value, setValue] = useState<ComposerValue>(EMPTY)
  const [files, setFiles] = useState<AttachmentFile[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scope = runtime?.scope
  const variants = useMemo(() => replyVariants(reply), [reply])
  if (!scope || reply.enabled === false) return null
  if (has(reply.show_if) && !conditionsMet(reply.show_if as never, scope)) return null
  const disabledReason = has(reply.disable_if) && conditionsMet(reply.disable_if as never, scope) ? reply.disable_if_reason || "Replies are closed here" : null
  const offered = variants.filter((v) => v.enabled && (!has(v.show_if) || conditionsMet(v.show_if as never, scope)))
  const input = reply.input ?? "text"
  const workflowId = reply.action.kind === "start_workflow" ? reply.action.workflow_id : null

  const send = async (index: number) => {
    const v = variants[index]
    if (!v || busy || !runtime) return
    const draft = { value, files }
    const text = composerText(input, value).trim()
    const html = input === "rich_text" ? value.html : replyTextHtml(value.text)
    const ids = files.map((f) => f.id).join(",")
    // One key per send: a repeat of this send (a double press, a retried request) replays instead of running twice.
    const key = `rp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    setBusy(true)
    setError(null)
    if (reply.optimistic !== false) {
      onPending({ id: key, body: text, files: files.map((f) => f.name) })
      setValue(EMPTY)
      setFiles([])
    }
    let detached = false
    const restore = (error: string | null) => {
      setValue((cur) => (composerText(input, cur).trim() ? cur : draft.value))
      setFiles((cur) => (cur.length ? cur : draft.files))
      setError(`Not sent: ${error ?? "try again"}. Your reply is kept.`)
    }
    const confirmed = async () => { if (reply.on_result?.refresh !== "none") { askFresh(context.app, [widget.id]); await refetch() } }
    try {
      const outcomes = await runtime.raise({
        type: "reply_sent", widget: widget.id, button: index, key,
        answers: replyAnswers(reply, { text, html, files: ids }),
        payload: { widget: widget.id, index, label: v.label, reply: { text, html, files: ids } },
      })
      const r = replySent(reply, v, outcomes, widget.id)
      const settled = outcomes.find((o) => o.rule === replyRuleId(widget.id, v.index))?.settled
      if (r.sent && settled) {
        // Started in the background: the box is free now; the outcome arrives later.
        detached = true
        setValue((cur) => (reply.optimistic === false ? EMPTY : cur))
        if (reply.optimistic === false) setFiles([])
        void settled.then(async (final) => {
          const done = replySent(reply, v, [final], widget.id)
          if (done.sent) await confirmed()
          else restore(done.error)
        }).finally(() => onPending(null, key))
      } else if (r.sent) {
        setValue(EMPTY)
        setFiles([])
        await confirmed()
      } else {
        setValue(draft.value)
        setFiles(draft.files)
        setError(`Not sent: ${r.error ?? "try again"}. Your reply is kept.`)
      }
    } finally {
      if (!detached) onPending(null, key)
      setBusy(false)
    }
  }

  const fileRules = reply.attachments ? (({ input: _i, ...rules }) => { void _i; return rules })(reply.attachments) : null
  return (
    <div className="sticky bottom-0 border-t border-border-subtle bg-[var(--theme-card-bg,var(--color-panel))] pt-2" data-conversation-reply>
      <MessageComposer id={`reply-${widget.id}`} input={input} toolbar={reply.toolbar ?? "basic"} value={value} onChange={(v) => { setValue(v); if (error) setError(null) }}
        placeholder={reply.placeholder ?? "Write a reply…"} maxLength={reply.max_length ?? null} showCounter={reply.show_counter} sendOnEnter={reply.send_on_enter !== false}
        sends={offered.map((v) => ({ key: v.index, label: v.label, icon: v.icon }))} onSend={(k) => void send(k)} extraDisplay={reply.extra_display ?? "menu"}
        busy={busy} disabledReason={disabledReason} error={error} canSendEmpty={!!reply.attachments} label={widget.title ? `Reply: ${widget.title}` : "Reply"}
        files={reply.attachments && workflowId ? {
          count: files.length,
          node: (
            <FormAttachmentsProvider source={{ kind: "start", workflowId }}>
              <AttachmentsField id={`reply-${widget.id}-files`} field={{ key: reply.attachments.input, label: "Attachments", type: "attachments", attachments: fileRules } as never} value={files} onChange={setFiles} disabled={busy} />
            </FormAttachmentsProvider>
          ),
        } : null} />
    </div>
  )
}
