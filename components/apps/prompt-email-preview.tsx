"use client"

/**
 * A prompt's email preview step (lib/apps/prompt-preview.ts): the email the
 * action would send for the values entered, fetched from the server
 * (apps.promptPreview — the preview saved on the page, read as the signed-in
 * person; no secrets reach the browser) and shown in the sandboxed
 * EmailPreview.
 */

import { useEffect, useState } from "react"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { serverQuery } from "@/lib/server-read"
import { EmailPreview } from "@/components/email-templates/email-preview"
import { extractPreheader } from "@/lib/email-editor/preview"
import type { PromptPreview } from "@/lib/apps/prompt-preview"

export type PromptPreviewSource = { app: string; page: string; filters?: Record<string, unknown>; row?: Record<string, unknown> | null; draft?: boolean }

export function PromptEmailPreview({ preview, values, source }: { preview: PromptPreview; values: Record<string, string>; source?: PromptPreviewSource }) {
  const q = useQuery({
    queryKey: ["apps", "promptPreview", source?.app, source?.page, preview, values, source?.row ?? null, source?.filters ?? null],
    enabled: !!source,
    queryFn: async () => (await serverQuery("apps.promptPreview", {
      app: source!.app, page: source!.page, preview: preview as never, values,
      row: (source!.row ?? null) as never, filters: (source!.filters ?? {}) as never, draft: source!.draft ?? null,
    })) as { subject: string; html: string; text: string; to: string; from: string },
    staleTime: 30_000,
    retry: false,
  })
  const p = q.data
  return (
    <EmailPreview
      className="h-[60vh] min-h-0 rounded-md border border-border-subtle"
      html={p?.html ?? ""}
      subject={p?.subject ?? ""}
      preheader={p ? extractPreheader(p.html) : undefined}
      text={p?.text || null}
      from={p?.from || null}
      to={p?.to || null}
      loading={q.isFetching}
      error={!source ? "Previews run on the saved page." : q.error ? (q.error as Error).message : null}
    />
  )
}

/**
 * A text preview (prompt.preview kind "text"): the body the reference renders
 * from the prompt values (a webhook payload) in a monospace block, and its
 * validity line (status_field). live: read again a moment after the values change.
 */
export function PromptTextPreview({ preview, values, source, live = false }: { preview: PromptPreview; values: Record<string, string>; source?: PromptPreviewSource; live?: boolean }) {
  const [settled, setSettled] = useState(values)
  const key = JSON.stringify(values)
  useEffect(() => {
    if (!live) { setSettled(values); return }
    const t = setTimeout(() => setSettled(values), 600)
    return () => clearTimeout(t)
  }, [key, live]) // eslint-disable-line react-hooks/exhaustive-deps
  const q = useQuery({
    queryKey: ["apps", "promptPreview", source?.app, source?.page, preview, settled, source?.row ?? null, source?.filters ?? null],
    enabled: !!source,
    queryFn: async () => (await serverQuery("apps.promptPreview", {
      app: source!.app, page: source!.page, preview: preview as never, values: settled,
      row: (source!.row ?? null) as never, filters: (source!.filters ?? {}) as never, draft: source!.draft ?? null,
    })) as { kind: "text"; body: string; status: string | null; ok: boolean | null },
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    retry: false,
  })
  const p = q.data
  return (
    <section className="space-y-1" aria-label={preview.label || "Preview"} data-prompt-text-preview>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg">{preview.label || "Preview"}</span>
        {q.isFetching && <span className="text-2xs text-fg-subtle">Updating…</span>}
      </div>
      {!source ? <p className="text-xs text-fg-muted">Previews run on the saved page.</p>
        : q.error ? <p role="alert" className="text-xs text-danger">{(q.error as Error).message}</p>
        : <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-subtle p-2 font-mono text-2xs text-fg" data-prompt-text-body>{p?.body ?? (q.isPending ? "…" : "")}</pre>}
      {p?.status && <p className={p.ok === false ? "text-2xs font-medium text-danger" : p.ok ? "text-2xs font-medium text-success" : "text-2xs text-fg-muted"} data-prompt-text-status={p.ok === null ? "" : String(p.ok)}>{p.status}</p>}
    </section>
  )
}

