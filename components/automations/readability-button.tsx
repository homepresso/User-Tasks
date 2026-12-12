"use client"

import { BookOpenCheck, Info, LayoutGrid, Rows3, TriangleAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover } from "@/components/ui/popover"
import { plural } from "@/lib/format/plural"
import type { SuggestedSection, WorkflowReadabilityCheck } from "@/lib/workflow-readability"

/**
 * The workflow designer's Readability tips (lib/workflow-readability): a
 * small status-bar count and a panel — can someone who opens this workflow
 * follow how it flows? Generic or missing labels, unlabelled paths, no
 * sections on a long flow, overlapping steps, dead ends, undescribed or
 * unused variables. Each tip selects its step; Tidy and "Add sections" fix
 * the layout ones in one click (one undo step each). The same tips come
 * back from the API / MCP writes, with the call that fixes them.
 */
export function ReadabilityButton({ checks, tidying, onSelectNode, onTidy, onAddSections }: {
  checks: WorkflowReadabilityCheck[]
  tidying?: boolean
  onSelectNode: (nodeId: string) => void
  onTidy: () => void
  onAddSections: (sections: SuggestedSection[]) => void
}) {
  if (!checks.length) return null
  const warnings = checks.filter((c) => c.severity === "warning").length
  return (
    <Popover width={420} aria-label="Readability tips"
      trigger={(t) => (
        <button {...t} type="button" data-readability={checks.length} className="inline-flex items-center gap-1 text-fg-muted hover:text-fg">
          <BookOpenCheck size={12} aria-hidden="true" className={warnings ? "text-warning" : "text-info"} />
          {plural(checks.length, "readability tip")}
        </button>
      )}>
      {(close) => (
        <div className="space-y-2" data-readability-panel="">
          <div>
            <p className="text-ui font-semibold text-fg">Readability</p>
            <p className="text-2xs text-fg-muted">What would make this workflow hard to follow for the next person who opens it. Never blocks publishing.</p>
          </div>
          <ul className="max-h-[55vh] space-y-1.5 overflow-y-auto pr-1">
            {checks.map((c, i) => (
              <li key={`${c.code}:${c.node_id ?? c.variable ?? c.edge_id ?? i}`} className="rounded-md border border-border-subtle p-2.5" data-readability-check={c.code}>
                <div className="flex items-start gap-2">
                  {c.severity === "warning" ? <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-label="Warning" /> : <Info className="mt-0.5 size-4 shrink-0 text-info" aria-label="Note" />}
                  <p className="min-w-0 flex-1 text-xs leading-relaxed text-fg">{c.message}</p>
                </div>
                {(c.fix || c.node_id) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-6">
                    {c.fix === "tidy" && <Button size="sm" variant="secondary" leadingIcon={<LayoutGrid />} disabled={tidying} onClick={() => { onTidy(); close() }} data-readability-fix="tidy">Tidy layout</Button>}
                    {c.fix === "add_sections" && c.sections?.length ? (
                      <Button size="sm" variant="secondary" leadingIcon={<Rows3 />} onClick={() => { onAddSections(c.sections!); close() }} data-readability-fix="add_sections">Add {plural(c.sections.length, "section")}</Button>
                    ) : null}
                    {c.node_id && c.fix !== "tidy" && <Button size="sm" variant="ghost" onClick={() => { onSelectNode(c.node_id!); close() }}>Show step</Button>}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <p className="text-2xs text-fg-muted">Suggested sections are named after their first step — rename them to the phase they stand for.</p>
        </div>
      )}
    </Popover>
  )
}
