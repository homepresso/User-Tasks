/**
 * User Task outcome ↔ edge label matching: the engine's routing
 * (lib/workflow-engine.ts) and the integrity check (lib/workflow-integrity.ts)
 * use the same rules, so what the check accepts is what runs.
 */
import { isErrorEdge } from './workflow-branches'

/** An outcome label reduced for matching ("Approved" ~ "Approve", "Declined" ~ "Decline"). */
export function normalizeOutcomeLabel(value: string | null | undefined): string {
  const base = String(value ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '')
  return base.replace(/(ation|ition|ment|ance|ence|ality|ality|ing|ed|al|e|s)$/g, '')
}

/** Does an edge label route a User Task outcome (exactly, or the same word in another form)? */
export function outcomeMatchesLabel(edgeLabel: string | null | undefined, outcome: string | null | undefined): boolean {
  const a = String(edgeLabel ?? '').toLowerCase().trim()
  const b = String(outcome ?? '').toLowerCase().trim()
  if (!a || !b) return false
  if (a === b) return true
  const na = normalizeOutcomeLabel(edgeLabel)
  const nb = normalizeOutcomeLabel(outcome)
  return Boolean(na && nb && na === nb)
}

/**
 * The run-time fallback when no edge label matches the chosen outcome: the
 * one edge whose label matches NO configured outcome, when exactly one
 * outcome has no edge (an outcome renamed after its edge was drawn). Never
 * an edge chosen by position. Null = nothing safe to follow.
 */
export function staleOutcomeEdge<E extends { label?: string | null }>(outcomes: string[], edges: E[], outcome: string): E | null {
  const unrouted = outcomes.filter((o) => !edges.some((e) => outcomeMatchesLabel(e.label, o)))
  if (unrouted.length !== 1 || !outcomeMatchesLabel(unrouted[0], outcome)) return null
  const stale = edges.filter((e) => e.label && !isErrorEdge({ label: e.label ?? undefined }) && !outcomes.some((o) => outcomeMatchesLabel(e.label, o)))
  return stale.length === 1 ? stale[0] : null
}

