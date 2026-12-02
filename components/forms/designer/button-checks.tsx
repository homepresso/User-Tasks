'use client'

import { useMemo } from 'react'
import { Wand2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { FormDefinition } from '@/lib/forms/definition'
import type { DesignerState } from '@/lib/forms/designer-state'
import { designerIdForKey } from '@/lib/forms/accessibility/designer'
import { buttonCheckFindings } from '@/lib/forms/button-wiring'

/**
 * The Checks tab's form behaviour checks (not part of the accessibility
 * score): Button fields with no action and no click rule
 * (lib/forms/button-wiring.ts), with a one-click fix — the "Add row to list"
 * rule — where the button plainly belongs to a List's inputs.
 */
export function ButtonChecks({ state, definition, onChange, onSelect }: {
  state: DesignerState
  definition: FormDefinition
  onChange: (next: DesignerState, tag?: string) => void
  onSelect: (designerId: string) => void
}) {
  const findings = useMemo(() => buttonCheckFindings(definition.fields, definition.layout), [definition])
  if (!findings.length) return null
  return (
    <section aria-labelledby="form-checks-buttons" data-testid="button-checks">
      <h3 id="form-checks-buttons" className="mb-1 flex items-center gap-1.5 text-2xs font-semibold">
        <span aria-hidden className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--theme-warning, var(--status-blocked))' }} />
        Button with no action ({findings.length})
      </h3>
      <ul className="space-y-1.5">
        {findings.map((f) => {
          const id = designerIdForKey(state, f.button)
          return (
            <li key={f.button} className="rounded-md border p-2 border-border" data-finding={`button-no-action-${f.button}`}>
              {id ? (
                <button type="button" onClick={() => onSelect(id)} className="text-left font-medium underline-offset-2 hover:underline" aria-label={`${f.message}. Select the button.`}>{f.message}</button>
              ) : <p className="font-medium">{f.message}</p>}
              <p className="mt-0.5 text-fg-muted">{f.help}</p>
              {f.rule && (
                <Button type="button" size="sm" variant="outline" className="mt-1.5 h-7" data-fix={`button-rule-${f.button}`}
                  onClick={() => onChange({ ...state, layout: { ...state.layout, rules: [...(state.layout.rules ?? []), f.rule!] } }, `button-rule-${f.button}-${Date.now()}`)}>
                  <Wand2 size={11} aria-hidden /> Add the rule
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
