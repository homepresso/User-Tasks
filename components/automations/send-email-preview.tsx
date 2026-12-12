"use client"

/**
 * Preview of the email a workflow step sends (Send Email; a User Task's
 * assignment notification template): rendered on the server by
 * lib/services/email-preview.ts with the SAME function the engine's
 * send_email node uses, so what you see is what goes out. Values: built-in
 * samples (the workflow variables' defaults, the template's declared
 * samples) or the values of a recent run of this workflow (a test run's too).
 * Nothing is sent.
 */

import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Select } from "@/components/ui/select"
import { EmailPreview } from "@/components/email-templates/email-preview"
import { listEmailSampleRuns, renderEmailPreview } from "@/app/actions/email-templates"
import { extractPreheader } from "@/lib/email-editor/preview"

export interface SendEmailPreviewConfig {
  email_template_id?: string | null
  template_variables?: Record<string, unknown> | null
  to?: string | null
  from?: string | null
  reply_to?: string | null
  subject?: string | null
  body?: string | null
}

/** Sample values from the workflow's variables: the default, else a [name] placeholder. */
export function workflowSampleVariables(vars: ReadonlyArray<{ name: string; defaultValue?: string | null }> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const v of vars ?? []) {
    const name = String(v.name ?? "").trim()
    if (name) out[name] = v.defaultValue !== undefined && v.defaultValue !== null && v.defaultValue !== "" ? String(v.defaultValue) : `[${name}]`
  }
  return out
}

export function SendEmailPreviewDialog({ open, onOpenChange, config, workflowId, sampleVariables, title = "Email preview" }: {
  open: boolean
  onOpenChange(open: boolean): void
  config: SendEmailPreviewConfig
  workflowId?: string | null
  sampleVariables?: Record<string, unknown>
  title?: string
}) {
  // '' = built-in sample values; otherwise a run id.
  const [runId, setRunId] = useState("")
  const runs = useQuery({
    queryKey: ["email-preview-runs", workflowId ?? null],
    queryFn: () => listEmailSampleRuns({ workflow_id: workflowId ?? null, limit: 10 }),
    enabled: open,
    staleTime: 60_000,
  })
  const preview = useQuery({
    queryKey: ["email-preview-render", config, runId, sampleVariables ?? null],
    queryFn: async () => {
      const r = await renderEmailPreview({
        template_id: config.email_template_id || null,
        mappings: config.template_variables ?? null,
        to: config.to ?? null, from: config.from ?? null, reply_to: config.reply_to ?? null,
        subject: config.email_template_id ? null : config.subject ?? null,
        body: config.email_template_id ? null : config.body ?? null,
        variables: sampleVariables ?? null,
        run_id: runId || null,
      })
      if (!r.ok) throw new Error(r.error)
      return r.preview
    },
    enabled: open,
    staleTime: 10_000,
  })
  const p = preview.data
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent size="xl" title={title} description={runId ? "Rendered with this run's values, exactly as the step would send it. Nothing is sent." : "Rendered with sample values, exactly as the step would send it. Nothing is sent."} className="h-[85vh]">
          <EmailPreview
            className="mt-3 min-h-0 flex-1 border-t border-border-subtle"
            html={p?.html ?? ""}
            subject={p?.subject ?? ""}
            preheader={p ? extractPreheader(p.html) : undefined}
            text={p?.text ?? null}
            from={p?.from || null}
            to={p?.to || null}
            loading={preview.isFetching}
            error={preview.error ? (preview.error as Error).message : null}
            toolbarExtra={
              <Select aria-label="Preview values" value={runId} onChange={(e) => setRunId(e.target.value)} className="h-7 text-xs" wrapperClassName="max-w-56" data-email-preview-source="">
                <option value="">Sample values</option>
                {(runs.data ?? []).length > 0 && (
                  <optgroup label="A recent run's values">
                    {(runs.data ?? []).map((r) => <option key={r.id} value={r.id}>{[r.title || r.workflow_name || "Run", r.status, r.started_at ? new Date(r.started_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : ""].filter(Boolean).join(" · ").slice(0, 90)}</option>)}
                  </optgroup>
                )}
              </Select>
            }
          />
        </DialogContent>
      )}
    </Dialog>
  )
}
