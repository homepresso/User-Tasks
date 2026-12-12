"use client"

import { useState } from "react"
import { Check, Copy, ShieldAlert } from "lucide-react"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"

/** The text shown and copied: the secret, or the snippet with {{value}} replaced by it. */
export function revealText(value: unknown, snippet?: string | null): string {
  const text = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)
  return snippet && snippet.includes("{{value}}") ? snippet.split("{{value}}").join(text) : text
}

export interface RevealState {
  title: string
  message: string
  value: string
  copyLabel: string
  resolve: () => void
}

/**
 * A run's one-time secret (button on_result reveal): the value in a
 * read-only monospace field with Copy, and a warning that it is shown only
 * once. Stays open until dismissed (no click-outside close); the value lives
 * only in this dialog's state and is dropped when it closes.
 */
export function SecretRevealDialog({ state, onClose }: { state: RevealState | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const close = () => { setCopied(false); state?.resolve(); onClose() }
  const copy = async () => {
    if (!state) return
    try { await navigator.clipboard?.writeText(state.value); setCopied(true) } catch { setCopied(false) }
  }
  return (
    <Dialog open={!!state} onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent size="md" title={state?.title || "Copy it now"} onPointerDownOutside={(e) => e.preventDefault()} onInteractOutside={(e) => e.preventDefault()} data-secret-reveal>
        <DialogBody>
          {state?.message && <p className="mb-2 whitespace-pre-line text-sm text-fg">{state.message}</p>}
          <textarea
            readOnly
            aria-label="Secret value"
            className="block w-full resize-none rounded-md border border-border bg-subtle p-2 font-mono text-xs text-fg"
            rows={Math.min(6, Math.max(2, Math.ceil((state?.value.length ?? 0) / 60)))}
            value={state?.value ?? ""}
            onFocus={(e) => e.currentTarget.select()}
            spellCheck={false}
            autoComplete="off"
            data-secret-value
          />
          <p className="mt-2 flex items-start gap-1.5 text-xs text-warning" role="note" data-secret-once>
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            This is shown only once. Copy it now and keep it somewhere safe: it can&apos;t be shown again.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" leadingIcon={copied ? <Check /> : <Copy />} onClick={() => void copy()} data-secret-copy>{copied ? "Copied" : state?.copyLabel || "Copy"}</Button>
          <Button onClick={close} data-secret-done>I&apos;ve copied it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
