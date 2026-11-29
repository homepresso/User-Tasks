'use client'

import { useId, useState, type ReactNode } from 'react'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { descriptionToHtml, looksLikeHtml } from '@/lib/html-sanitize'
import { VariableInput } from './variable-input'

/**
 * A User Task's instructions (config.task_description): plain text or HTML,
 * resolved at run time (lib/workflow-engine.ts resolveTaskDescriptionTemplate).
 * Write shows the source with {{ }} pills; Preview shows it the way the
 * assignee reads it (the task page's sanitiser, TaskDescription styles) with
 * variables as chips. Instructions holding HTML open in Preview, so a
 * reader sees formatted text rather than tags; the stored value is only
 * ever changed by typing in Write.
 */

/** Variable chips in the preview: {{name}} / {{= expression }} outside tags. */
const TOKEN_RE = /\{\{\s*(=\s*)?([^{}]+?)\s*\}\}/g
const VAR_CHIP = 'inline-flex max-w-full items-center rounded-md border border-primary/30 bg-primary-wash px-1.5 py-px align-baseline font-mono text-2xs font-medium text-primary-text'
const EXPR_CHIP = 'inline rounded-md border border-border bg-subtle px-1 py-px font-mono text-2xs font-medium text-fg'

/** Sanitised preview HTML with variables drawn as chips (attribute values are left alone). */
export function instructionsPreviewHtml(value: unknown): string {
  const html = descriptionToHtml(value)
  if (!html) return ''
  return html
    .split(/(<[^>]*>)/)
    .map((part) => (part.startsWith('<')
      ? part
      : part.replace(TOKEN_RE, (_m, expr: string | undefined, name: string) => (expr
        ? `<span class="${EXPR_CHIP}" data-instructions-expr="">ƒ ${name}</span>`
        : `<span class="${VAR_CHIP}" data-instructions-var="">${name}</span>`))))
    .join('')
}

export function TaskInstructionsInput({ value, onChange, extraVariables, label = 'Instructions', hint }: {
  value: string
  onChange: (value: string) => void
  extraVariables: { name: string; group: string }[]
  label?: string
  hint?: ReactNode
}) {
  const auto = useId()
  const labelId = `ti${auto}-label`
  const [mode, setMode] = useState<'write' | 'preview'>(() => (looksLikeHtml(value) ? 'preview' : 'write'))
  const preview = instructionsPreviewHtml(value)
  return (
    <div role="group" aria-labelledby={labelId} data-task-instructions={mode} data-config-field="">
      <div className="mb-1.5 flex items-center gap-2">
        <span id={labelId} className="text-xs font-medium text-fg">{label}</span>
        <SegmentedControl
          size="sm"
          aria-label={`${label} view`}
          className="ml-auto"
          value={mode}
          onValueChange={setMode}
          options={[{ value: 'write', text: 'Write' }, { value: 'preview', text: 'Preview' }]}
        />
      </div>
      {mode === 'write' ? (
        <VariableInput multiline rows={3} value={value} onChange={onChange} ariaLabel={label}
          placeholder="What the assignee needs to do. Plain text or HTML." extraVariables={extraVariables} />
      ) : (
        <div
          className="min-h-[4.5rem] rounded-md border border-border bg-subtle/40 px-3 py-2"
          aria-label={`${label} preview`}
          role="region"
          data-task-instructions-preview=""
        >
          {preview
            ? <div className="task-description text-xs text-fg" dangerouslySetInnerHTML={{ __html: preview }} />
            : <span className="text-xs text-fg-muted">No instructions yet. Choose Write to add them.</span>}
        </div>
      )}
      {hint != null && <p className="mt-1 text-2xs text-fg-muted">{hint}</p>}
    </div>
  )
}
