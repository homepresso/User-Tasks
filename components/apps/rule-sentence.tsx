"use client"

import { ruleSentence, type PhraseCtx } from "@/lib/apps/button-rule-links"
import type { AppRule } from "@/lib/apps/rules"
import { cn } from "@/lib/utils"

/**
 * A rule in plain words — When … If … Then … — as three short lines with
 * their keyword in front (lib/apps/button-rule-links.ts ruleSentence). Used
 * by the Rules list, the rule editor's header and a button's "When it is
 * clicked" summary, so a rule reads the same everywhere.
 */
export function RuleSentence({ rule, ctx, hideWhen = false, compact = false, className }: {
  rule: AppRule
  ctx: PhraseCtx
  /** Leave out "When …" (a button's own summary: the trigger is the button). */
  hideWhen?: boolean
  /** One line per part, truncated (lists). */
  compact?: boolean
  className?: string
}) {
  const s = ruleSentence(rule, ctx)
  const line = cn("flex min-w-0 gap-1.5", compact && "[&>span:last-child]:truncate")
  const kw = "w-9 shrink-0 text-2xs font-semibold uppercase tracking-wide text-primary-text"
  return (
    <div className={cn("min-w-0 space-y-0.5 text-xs text-fg", className)} data-rule-sentence={rule.id}>
      {!hideWhen && <p className={line}><span className={kw}>When</span><span className="min-w-0">{s.when}</span></p>}
      {s.if && <p className={line}><span className={kw}>If</span><span className="min-w-0">{s.if}</span></p>}
      <p className={line}>
        <span className={kw}>Then</span>
        {s.then.length
          ? compact ? <span className="min-w-0">{s.then.join(" → ")}</span>
            : <span className="min-w-0"><ol className="space-y-0.5">{s.then.map((t, i) => <li key={i} className="break-words">{s.then.length > 1 ? `${i + 1}. ` : ""}{t}</li>)}</ol></span>
          : <span className="min-w-0 italic text-fg-muted">nothing yet — add an action</span>}
      </p>
    </div>
  )
}
