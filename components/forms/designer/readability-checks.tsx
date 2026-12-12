'use client'

import { useMemo } from 'react'
import { Wand2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { FormDefinition } from '@/lib/forms/definition'
import type { DesignerState } from '@/lib/forms/designer-state'
import { designerIdForKey } from '@/lib/forms/accessibility/designer'
import { formReadabilityChecks, suggestFormLayout } from '@/lib/forms/readability'

/**
 * The Checks tab's readability tips (lib/forms/readability.ts; not part of
 * the accessibility score): missing or generic labels, a long form on
 * one-field rows, no sections, complex fields without help, placeholder
 * button text. "Arrange fields" applies the suggested layout (short fields
 * side by side, key-prefix groups as sections) as one undo step. The same
 * tips come back from forms_create / forms_update.
 */
export function ReadabilityChecks({ state, definition, onChange, onSelect }: {
  state: DesignerState
  definition: FormDefinition
  onChange: (next: DesignerState, tag?: string) => void
  onSelect: (designerId: string) => void
}) {
  const checks = useMemo(() => formReadabilityChecks({ fields: definition.fields, layout: definition.layout, buttons: definition.buttons ?? [] }), [definition])
  if (!checks.length) return null
  const arrange = () => {
    const next = suggestFormLayout(definition.fields, definition.layout ?? state.layout)
    if (next) onChange({ ...state, layout: { ...state.layout, ...next, rows: next.rows, sections: next.sections } }, `arrange-${Date.now()}`)
  }
  return (
    <section aria-labelledby="form-checks-readability" data-testid="readability-checks">
      <h3 id="form-checks-readability" className="mb-1 flex items-center gap-1.5 text-2xs font-semibold">
        <span aria-hidden className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--theme-info, var(--status-info))' }} />
        Readability ({checks.length})
      </h3>
      <ul className="space-y-1.5">
        {checks.map((c, i) => {
          const id = c.field_key ? designerIdForKey(state, c.field_key) : null
          return (
            <li key={`${c.code}:${c.field_key ?? c.button_id ?? i}`} className="rounded-md border p-2 border-border" data-finding={`readability-${c.code}`}>
              {id ? (
                <button type="button" onClick={() => onSelect(id)} className="text-left underline-offset-2 hover:underline" aria-label={`${c.message} Select the field.`}>{c.message}</button>
              ) : <p>{c.message}</p>}
              {c.fix === 'arrange' && (
                <Button type="button" size="sm" variant="outline" className="mt-1.5 h-7" data-fix="arrange-fields" onClick={arrange}>
                  <Wand2 size={11} aria-hidden /> Arrange fields
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
