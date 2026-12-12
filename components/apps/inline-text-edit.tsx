"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Pencil } from "lucide-react"
import { cn } from "@/lib/utils"

/**
 * Text people with edit access rename in place (the App builder's header
 * title and subtitle): click (or Enter / F2 on it) to edit, Enter or
 * leaving the field saves, Esc cancels. `onSave` returns an error message
 * to keep the field open with it, or null when saved. A required value
 * can't be saved empty. Unchanged text saves nothing.
 */
export function InlineTextEdit({ value, onSave, label, placeholder, maxLength = 120, required = false, display, className, inputClassName }: {
  value: string
  onSave: (next: string) => Promise<string | null>
  /** What is being edited, for screen readers ("App name"). */
  label: string
  placeholder?: string
  maxLength?: number
  required?: boolean
  /** Shown when not editing (default: the value, else the placeholder, muted). */
  display?: ReactNode
  className?: string
  inputClassName?: string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  useEffect(() => { if (editing) { input.current?.focus(); input.current?.select() } }, [editing])

  const start = () => { setDraft(value); setError(null); settled.current = false; setEditing(true) }
  const cancel = () => { settled.current = true; setEditing(false); setError(null); setDraft(value) }
  const save = async () => {
    if (settled.current || saving) return
    const next = draft.trim()
    if (next === value.trim()) { cancel(); return }
    if (required && !next) { setError(`${label} can’t be empty`); input.current?.focus(); return }
    setSaving(true)
    const problem = await onSave(next).catch((e: unknown) => (e instanceof Error ? e.message : "Could not save"))
    setSaving(false)
    if (problem) { setError(problem); input.current?.focus(); return }
    settled.current = true
    setEditing(false)
  }

  if (editing) {
    return (
      <span className={cn("block min-w-0", className)} data-inline-edit="editing">
        <input ref={input} value={draft} maxLength={maxLength} placeholder={placeholder} aria-label={label} aria-invalid={!!error || undefined}
          disabled={saving} onChange={(e) => { setDraft(e.target.value); setError(null) }}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); void save() }
            else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel() }
          }}
          onBlur={() => void save()}
          className={cn("w-full min-w-[8rem] max-w-full rounded-md border border-border-strong bg-panel px-1.5 text-fg outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]", inputClassName)} />
        {error && <span role="alert" className="mt-0.5 block text-2xs font-normal text-danger">{error}</span>}
      </span>
    )
  }
  return (
    <button type="button" onClick={start} onKeyDown={(e) => { if (e.key === "F2") { e.preventDefault(); start() } }}
      title={`Rename: ${label.toLowerCase()} (click to edit, Enter to save, Esc to cancel)`} aria-label={`${label}: ${value || "empty"}. Click to edit`}
      className={cn("group/inline inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md text-left -mx-1 px-1 hover:bg-[color-mix(in_oklab,currentColor_8%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]", className)} data-inline-edit="view">
      <span className="min-w-0 truncate">{display ?? (value || <span className="opacity-60">{placeholder}</span>)}</span>
      <Pencil className="size-3.5 shrink-0 opacity-0 transition-opacity group-hover/inline:opacity-60 group-focus-visible/inline:opacity-60" aria-hidden />
    </button>
  )
}
