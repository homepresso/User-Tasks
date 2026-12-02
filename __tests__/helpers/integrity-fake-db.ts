/**
 * A tiny in-memory stand-in for the Supabase query builder (from / select /
 * eq / in / is / order / limit / range / maybeSingle), enough for the
 * integrity loaders and the where-used scans. Rows are plain objects per
 * table; head + count returns the count.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function fakeDb(tables: Record<string, any[]>) {
  const reads: string[] = []
  const from = (name: string) => {
    reads.push(name)
    let rows = [...(tables[name] ?? [])]
    let head = false
    let count = false
    let single = false
    const q: any = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => { head = Boolean(opts?.head); count = Boolean(opts?.count); return q },
      eq: (col: string, v: unknown) => { rows = rows.filter((r) => r[col] === v || (r[col] === undefined && col === 'tenant_id')); return q },
      neq: (col: string, v: unknown) => { rows = rows.filter((r) => r[col] !== v); return q },
      in: (col: string, vs: unknown[]) => { rows = rows.filter((r) => vs.includes(r[col])); return q },
      is: (col: string, v: unknown) => { rows = rows.filter((r) => (r[col] ?? null) === v); return q },
      gt: (col: string, v: any) => { rows = rows.filter((r) => String(r[col]) > String(v)); return q },
      order: (col: string) => { rows = [...rows].sort((a, b) => String(a[col]).localeCompare(String(b[col]))); return q },
      limit: (n: number) => { rows = rows.slice(0, n); return q },
      range: (a: number, b: number) => { rows = rows.slice(a, b + 1); return q },
      maybeSingle: () => { single = true; return q },
      single: () => { single = true; return q },
      then: (resolve: any, reject: any) => Promise.resolve(head ? { data: null, count: rows.length, error: null } : { data: single ? rows[0] ?? null : rows, ...(count ? { count: rows.length } : {}), error: null }).then(resolve, reject),
    }
    return q
  }
  return { from, reads }
}
