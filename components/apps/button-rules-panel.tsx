"use client"

import { createContext, useContext } from "react"
import { ArrowRightLeft, MousePointerClick, Pencil, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { canMoveToRules, legacyRuleOf, rulesForButton, type PhraseCtx } from "@/lib/apps/button-rule-links"
import { startsDirectly } from "@/lib/apps/button-rules"
import type { AppRule } from "@/lib/apps/rules"
import { RuleSentence } from "./rule-sentence"

/**
 * A button's "When it is clicked" in its settings (lib/apps/button-rule-links.ts):
 * a short summary of the rules that run when it is clicked, each with
 * "Edit in Rules", plus "Add a rule for this button" — the rules themselves
 * are created and edited only in the Rules dialog. A button that still
 * carries its own steps (older pages) says so and offers "Move into Rules".
 *
 * The page builder provides the rules and the actions through
 * ButtonRulesContext; without it (a data widget's empty-state button, the
 * app spec preview) nothing is shown and the button editor is as before.
 */

export interface ButtonRulesApi {
  pageRules: readonly AppRule[]
  appRules: readonly AppRule[]
  ctx: PhraseCtx
  /** Create a rule for this button in Rules (pre-filled) and open it there. */
  onAdd: (widgetId: string, index: number) => void
  /** Open Rules on this rule. */
  onEdit: (id: string, scope: "page" | "app") => void
  /** Turn the button's own steps into a rule (the button then runs its rules) and open it. */
  onMoveToRules: (widgetId: string, index: number) => void
  /** Buttons reordered / removed: order[newIndex] = oldIndex, `before` buttons before. */
  onButtonsReordered: (widgetId: string, order: number[], before: number) => void
}

export const ButtonRulesContext = createContext<ButtonRulesApi | null>(null)
export const useButtonRules = () => useContext(ButtonRulesContext)

export function ButtonRulesSummary({ widgetId, index, button, movable = true }: { widgetId: string; index: number; button: { label: string; action: { kind: string } }; /** Offer "Set up in Rules" (Buttons widgets; not tiles). */ movable?: boolean }) {
  const api = useButtonRules()
  if (!api) return null
  const page = rulesForButton(api.pageRules, widgetId, index)
  const app = rulesForButton(api.appRules, widgetId, index)
  const legacy = legacyRuleOf(api.ctx.widgets, widgetId, index)
  const own = [...page.exact.map((r) => ({ r, scope: "page" as const })), ...app.exact.map((r) => ({ r, scope: "app" as const }))]
  const shared = [...page.shared.map((r) => ({ r, scope: "page" as const })), ...app.shared.map((r) => ({ r, scope: "app" as const }))]
  const kind = button.action.kind
  const opensStartForm = kind === "start_workflow" && !startsDirectly(button.action)
  return (
    <section className="space-y-1.5 rounded-md border border-border bg-subtle/40 p-2" aria-label={`When “${button.label}” is clicked`} data-button-rules={`${widgetId}:${index}`}>
      <h4 className="flex items-center gap-1 text-xs font-medium text-fg"><MousePointerClick className="size-3.5" aria-hidden /> When it is clicked</h4>

      {legacy && (
        <div className="space-y-1 rounded-md border border-warning bg-warning-wash p-1.5" data-button-legacy-rule>
          <p className="text-2xs text-fg">Its steps are set up on the button itself (older style), so they don’t show with your other rules.</p>
          <RuleSentence rule={legacy} ctx={api.ctx} hideWhen compact />
          <Button size="sm" variant="secondary" leadingIcon={<ArrowRightLeft />} onClick={() => api.onMoveToRules(widgetId, index)} data-button-move-to-rules>Move into Rules</Button>
          <p className="text-2xs text-fg-muted">It works the same afterwards; you then see and change it in Rules.</p>
        </div>
      )}

      {own.length > 0 && (
        <ul className="space-y-1" aria-label="Rules for this button">
          {own.map(({ r, scope }) => (
            <li key={`${scope}:${r.id}`} className="flex items-start gap-1.5 rounded border border-border-subtle bg-panel px-1.5 py-1" data-button-rule={r.id}>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1 truncate text-2xs font-medium text-fg">{r.name || r.id}{!r.enabled && <Badge>Off</Badge>}{scope === "app" && <Badge tone="info">Whole app</Badge>}</p>
                <RuleSentence rule={r} ctx={api.ctx} hideWhen compact className="text-2xs" />
              </div>
              <Button size="sm" variant="ghost" leadingIcon={<Pencil />} onClick={() => api.onEdit(r.id, scope)} aria-label={`Edit “${r.name || r.id}” in Rules`} data-button-rule-edit={r.id}>Edit in Rules</Button>
            </li>
          ))}
        </ul>
      )}

      {shared.length > 0 && (
        <p className="text-2xs text-fg-muted">
          Also runs {shared.length === 1 ? "a rule" : `${shared.length} rules`} for any button:{" "}
          {shared.map(({ r, scope }, i) => (
            <span key={`${scope}:${r.id}`}>{i > 0 && ", "}<button type="button" className="font-medium text-primary-text underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none" onClick={() => api.onEdit(r.id, scope)}>{r.name || r.id}</button></span>
          ))}
        </p>
      )}

      {!own.length && !legacy && (
        <p className="text-2xs text-fg-muted">
          {kind === "run_rules" ? "No rules yet, so clicking it does nothing. Add a rule to say what it does." : "No rules — clicking it only does the action above. Add a rule to do more (set values, ask for details, call an API…)."}
        </p>
      )}

      <div className="flex flex-wrap gap-1">
        {movable && opensStartForm && canMoveToRules(button.action) && (
          <Button size="sm" variant="secondary" leadingIcon={<ArrowRightLeft />} onClick={() => api.onMoveToRules(widgetId, index)} data-button-set-up-in-rules
            title="Opens the start form from a rule instead (the same as now) — change it there to start at once with values, ask for details first or react to the result">Set up in Rules</Button>
        )}
        <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => api.onAdd(widgetId, index)} data-button-add-rule>Add a rule for this button</Button>
      </div>
    </section>
  )
}
