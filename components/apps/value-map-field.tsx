"use client"

import { useState } from "react"
import { Textarea } from "@/components/ui/textarea"

/** A value → text map as "value = text" lines (parsed when the field loses focus); `allowed` keeps only those texts (tones). */
export function parseValueMap(text: string, allowed?: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=")
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (!key || !value || (allowed && !allowed.includes(value))) continue
    out[key] = value
  }
  return out
}

export const valueMapText = (map: Record<string, string> | null | undefined) => Object.entries(map ?? {}).map(([k, v]) => `${k} = ${v}`).join("\n")

export function ValueMapField({ label, hint, value, onChange, placeholder, allowed }: {
  label: string; hint?: string; value: Record<string, string> | null | undefined; onChange: (next: Record<string, string> | undefined) => void; placeholder?: string; allowed?: readonly string[]
}) {
  const [text, setText] = useState(() => valueMapText(value))
  return (
    <label className="block space-y-1" data-value-map>
      <span className="text-xs font-medium text-fg-muted">{label}</span>
      <Textarea rows={3} value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)}
        onBlur={() => { const map = parseValueMap(text, allowed); onChange(Object.keys(map).length ? map : undefined); setText(valueMapText(map)) }}
        className="font-mono text-xs" />
      {hint && <span className="block text-2xs text-fg-subtle">{hint}</span>}
    </label>
  )
}
