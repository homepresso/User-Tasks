/**
 * What an edit removes, shown on the confirmation card BEFORE it happens:
 *
 *  - forms_update with `layout`: the layout is replaced whole (pages,
 *    sections, rules, state flags, data binding) — the card says so and
 *    lists the rules / pages / sections the new layout drops.
 *  - forms_update with `fields`: removed (or re-keyed) fields checked
 *    against the workflows that read them (forms_usages field_keys).
 *  - data_tables_update_schema: removed (or re-keyed) columns checked
 *    against workflows, forms, reports and lookups (data_tables_usages).
 *
 * Reads go through the person's own tools; a failed read adds nothing.
 */
import { describeDependents, type Dependent } from '@/lib/services/dependents'
import { slugifyColumnName } from '@/lib/data-table-cells'

/* eslint-disable @typescript-eslint/no-explicit-any -- tool arguments are JSON */

const json = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try { return JSON.parse(v) } catch { return undefined }
}
const arr = (v: unknown): any[] => (Array.isArray(json(v)) ? json(v) : [])
const quote = (xs: string[], max = 6) => xs.slice(0, max).map((x) => `“${x}”`).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '')

/** The layout parts a replacement keeps or drops: rules, pages, sections, state flags, data binding. */
export function layoutReplacement(before: any, after: any): { lines: string[]; warnings: string[] } {
  const lines: string[] = []
  const warnings: string[] = []
  const b = json(before) ?? {}
  const a = json(after) ?? {}
  const named = (xs: any[], key: (x: any) => string) => xs.map(key).filter(Boolean)
  const parts: Array<[string, string[], string[]]> = [
    ['rules', named(arr(b.rules), (r) => String(r?.name ?? r?.id ?? '')), named(arr(a.rules), (r) => String(r?.name ?? r?.id ?? ''))],
    ['pages', named(arr(b.pages), (p) => String(p?.title ?? p?.id ?? '')), named(arr(a.pages), (p) => String(p?.title ?? p?.id ?? ''))],
    ['sections', named(arr(b.sections), (s) => String(s?.title ?? s?.key ?? '')), named(arr(a.sections), (s) => String(s?.title ?? s?.key ?? ''))],
    ['state flags', named(arr(b.state?.flags), (f) => String(f?.key ?? '')), named(arr(a.state?.flags), (f) => String(f?.key ?? ''))],
  ]
  const counts = parts.filter(([, x, y]) => x.length || y.length).map(([label, x, y]) => `${label} ${x.length} → ${y.length}`)
  lines.push(`Replaces the whole layout${counts.length ? ` (${counts.join(', ')})` : ''}`)
  for (const [label, x, y] of parts) {
    const removed = x.filter((v) => !y.includes(v))
    if (removed.length) warnings.push(`The new layout drops ${removed.length} ${label}: ${quote(removed)} — send the whole layout with them kept, unless removing them is intended`)
  }
  if ((b.data_target || b.target) && !(a.data_target || a.target)) warnings.push('The new layout drops the form\'s data binding')
  return { lines, warnings }
}

function dependentWarnings(what: string, removed: string[], deps: Dependent[], restricted = 0): string[] {
  if (!deps.length && !restricted) return []
  // Restricted dependents (object grants) arrive counted, not named: what they use isn't known either.
  const used = deps.length ? [...new Set(deps.flatMap((d) => d.uses))] : removed
  return [`Removing ${what} ${quote(used)} breaks what uses ${used.length === 1 ? 'it' : 'them'}: ${describeDependents(deps, 6, restricted).join('; ')}`]
}

/** Extra card lines / warnings for an edit that removes things others depend on. */
export async function removalChecks(tool: string, args: Record<string, any>, current: any, read: (name: string, a: Record<string, any>) => Promise<any>): Promise<{ lines: string[]; warnings: string[] }> {
  const lines: string[] = []
  const warnings: string[] = []
  try {
    if (tool === 'forms_update' && current) {
      if (args.layout !== undefined) {
        const r = layoutReplacement(current.layout, args.layout)
        lines.push(...r.lines)
        warnings.push(...r.warnings)
      }
      if (args.fields !== undefined) {
        const next = new Set(arr(args.fields).map((f) => String(f?.key ?? '')))
        const removed = arr(current.fields).map((f) => String(f?.key ?? '')).filter((k) => k && !next.has(k))
        if (removed.length) {
          const res = await read('forms_usages', { form_id: args.form_id, field_keys: removed })
          warnings.push(...dependentWarnings('field', removed, Array.isArray(res?.field_usages) ? res.field_usages : []))
        }
      }
    }
    if (tool === 'data_tables_update_schema' && current) {
      const next = new Set(arr(args.columns).map((c) => String(c?.key || slugifyColumnName(String(c?.name ?? '')))))
      const removed = arr(current.columns ?? current.schema?.columns).map((c) => String(c?.key ?? '')).filter((k) => k && !next.has(k) && !['id', 'date_created'].includes(k))
      if (removed.length) {
        const res = await read('data_tables_usages', { table_id: args.table_id, columns: removed })
        warnings.push(...dependentWarnings('column', removed, Array.isArray(res?.dependents) ? res.dependents : [], Number(res?.restricted_dependents) || 0))
      }
    }
  } catch { /* where-used is advisory */ }
  return { lines, warnings }
}
