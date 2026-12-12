/**
 * A small evaluator for PostgREST `or=(…)` filter strings, for test fakes:
 * `col.eq.v`, `col.neq.v`, `col.is.null`, `col.in.(a,b)` and nested
 * `and(…)` / `or(…)`. Anything else matches (as the fakes ignore it).
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- rows */

function splitTop(expr: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of expr) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

function clause(row: any, part: string): boolean {
  const nested = /^(and|or)\((.*)\)$/.exec(part)
  if (nested) {
    const parts = splitTop(nested[2])
    return nested[1] === 'and' ? parts.every((p) => clause(row, p)) : parts.some((p) => clause(row, p))
  }
  const m = /^([a-z_]+)\.(eq|neq|is|in)\.(.*)$/.exec(part)
  if (!m) return true
  const [, col, op, raw] = m
  const value = row[col]
  if (op === 'eq') return String(value) === raw
  if (op === 'neq') return value == null || String(value) !== raw
  if (op === 'is') return raw === 'null' ? value == null : String(value) === raw
  if (op === 'in') return raw.replace(/^\(|\)$/g, '').split(',').includes(String(value))
  return true
}

/** Does `row` match the or-list `expr` ("a.eq.1,and(b.is.null,c.in.(x,y))")? */
export function matchesOr(row: any, expr: string): boolean {
  return splitTop(expr).some((p) => clause(row, p))
}
