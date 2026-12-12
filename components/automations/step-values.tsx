"use client"

import { useState } from "react"
import { Check, ClipboardCopy } from "lucide-react"

/** Values longer than this (as text) start collapsed. */
const COLLAPSE_AT = 120

function asText(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function CopyJsonButton({ value, label }: { value: unknown; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 text-2xs text-fg-muted hover:text-fg"
      aria-label={label}
      data-copy-json=""
      onClick={() => {
        void navigator.clipboard?.writeText(JSON.stringify(value, null, 2))
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <ClipboardCopy size={12} aria-hidden="true" />}
      {copied ? "Copied" : "Copy JSON"}
    </button>
  )
}

function ValueCell({ value }: { value: unknown }) {
  const text = asText(value)
  const structured = value !== null && typeof value === "object"
  const sensitive = structured && !Array.isArray(value) && (value as { $sensitive?: unknown }).$sensitive === true
  if (sensitive) return <span className="text-fg-muted italic">[sensitive]</span>
  if (text.length <= COLLAPSE_AT && !text.includes("\n")) {
    return <span className={`break-all ${structured || value === null ? "font-mono" : ""}`}>{text === "" ? <span className="text-fg-muted">(empty)</span> : text}</span>
  }
  const preview = text.replace(/\s+/g, " ").slice(0, 60)
  return (
    <details className="min-w-0" data-step-value-collapsed="">
      <summary className="cursor-pointer truncate text-fg-muted hover:text-fg">{preview}…</summary>
      <pre className="mt-1 text-2xs font-mono whitespace-pre-wrap break-all rounded-md p-1.5 max-h-48 overflow-auto bg-subtle text-fg">{text}</pre>
    </details>
  )
}

/**
 * A step's Inputs or Output in the run's step details: key / value rows
 * (long values collapsed) with Copy JSON. A non-object value shows as JSON.
 */
export function StepValues({ title, value, empty }: { title: string; value: Record<string, unknown> | null | undefined; empty: string }) {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []
  return (
    <section className="px-3 pb-3" aria-label={title} data-step-values={title.toLowerCase()}>
      <div className="flex items-center justify-between mb-1">
        <p className="text-xs font-medium text-fg-muted">{title}</p>
        {entries.length > 0 && <CopyJsonButton value={value} label={`Copy ${title.toLowerCase()} as JSON`} />}
      </div>
      {entries.length > 0 ? (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs rounded-md p-2 bg-subtle">
          {entries.map(([key, v]) => (
            <div key={key} className="contents">
              <dt className="text-fg-muted font-mono truncate max-w-32" title={key}>{key}</dt>
              <dd className="min-w-0"><ValueCell value={v} /></dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-xs text-fg-muted">{empty}</p>
      )}
    </section>
  )
}
