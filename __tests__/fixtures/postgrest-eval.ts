/**
 * An in-memory PostgREST stand-in that EVALUATES the filters a query
 * builds — eq / neq / gt / gte / lt / lte / is / not.is / in / ilike /
 * contains, `or()` strings (with nested `and(...)`), json paths
 * (`col->>key`, `col->a->>b`), embedded columns (`team.tenant_id`) — plus
 * to-one embeds by alias (`workflow:workflows(...)` joins workflows on
 * workflow_id; `assignee:users!fk(...)` on assignee_id), ordering (also by
 * an embed's column, `workflow(name)`, nulls first / last, enum orders),
 * range / limit and exact counts. For tests of query builders whose
 * meaning matters (visibility + filters), where supabase-memory (which
 * ignores `or`) is not enough. Unknown tables are empty; rpc returns [].
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

type Row = Record<string, any>
type Filter = (row: Row) => boolean

export interface EvalDbOptions {
  /** Enum columns: their values in declaration order (ORDER BY follows it). */
  enums?: Record<string, readonly string[]>
}

function jsonContains(have: unknown, want: unknown): boolean {
  if (Array.isArray(want)) return Array.isArray(have) && want.every((w) => have.some((h) => jsonContains(h, w)))
  if (want && typeof want === 'object') return !!have && typeof have === 'object' && Object.entries(want as Record<string, unknown>).every(([k, v]) => jsonContains((have as Record<string, unknown>)[k], v))
  return have === want
}

/** A column path's value: `a`, `a->b->>c` (text), `rel.col` (an embed's column). */
function valueOf(row: Row, path: string): unknown {
  if (path.includes('->')) {
    const parts = path.split(/->>?/)
    const textual = /->>[^>]*$/.test(path)
    let v: any = row[parts[0]]
    for (const p of parts.slice(1)) v = v && typeof v === 'object' ? v[p] : undefined
    if (v === undefined || v === null) return null
    return textual && typeof v !== 'string' ? (typeof v === 'object' ? JSON.stringify(v) : String(v)) : v
  }
  const rel = /^(\w+)\((\w+)\)$/.exec(path)
  if (rel) return row[rel[1]]?.[rel[2]] ?? null
  if (path.includes('.')) {
    const [a, b] = path.split('.')
    return row[a]?.[b] ?? null
  }
  return row[path] ?? null
}

const isNum = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v))
function cmp(a: unknown, b: unknown): number {
  if (isNum(a) && isNum(b)) return Number(a) - Number(b)
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}
function likeRe(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue }
    re += c === '%' ? '.*' : c === '_' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'is')
}
const unquote = (v: string) => (v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v)

function op(field: string, operator: string, raw: unknown): Filter {
  return (row) => {
    const v = valueOf(row, field)
    switch (operator) {
      case 'eq': return v !== null && String(v) === String(raw)
      case 'neq': return v !== null && String(v) !== String(raw)
      case 'gt': return v !== null && cmp(v, raw) > 0
      case 'gte': return v !== null && cmp(v, raw) >= 0
      case 'lt': return v !== null && cmp(v, raw) < 0
      case 'lte': return v !== null && cmp(v, raw) <= 0
      case 'is': return raw === null || raw === 'null' ? v === null : v === raw
      case 'in': return v !== null && (raw as unknown[]).map(String).includes(String(v))
      case 'ilike': return v !== null && likeRe(String(raw)).test(String(v))
      case 'like': return v !== null && likeRe(String(raw)).test(String(v))
      default: throw new Error(`postgrest-eval: unsupported operator ${operator}`)
    }
  }
}

/** Split on commas outside parentheses and quotes. */
function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, quote = false, cur = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\' && quote) { cur += c + s[++i]; continue }
    if (c === '"') quote = !quote
    if (!quote && c === '(') depth++
    if (!quote && c === ')') depth--
    if (!quote && depth === 0 && c === ',') { out.push(cur); cur = ''; continue }
    cur += c
  }
  if (cur) out.push(cur)
  return out
}

/** One `or()` / `and()` term → a filter. */
function term(t: string): Filter {
  const s = t.trim()
  const group = /^(and|or)\(([\s\S]*)\)$/.exec(s)
  if (group) {
    const parts = splitTop(group[2]).map(term)
    return group[1] === 'and' ? (row) => parts.every((f) => f(row)) : (row) => parts.some((f) => f(row))
  }
  const m = /^(.+?)\.(not\.)?(eq|neq|gt|gte|lt|lte|is|in|ilike|like)\.([\s\S]*)$/.exec(s)
  if (!m) throw new Error(`postgrest-eval: cannot parse "${s}"`)
  const [, field, not, operator, rawValue] = m
  let value: unknown = unquote(rawValue)
  if (operator === 'in') value = splitTop(rawValue.replace(/^\(|\)$/g, '')).map(unquote)
  if (operator === 'is') value = rawValue === 'null' ? null : rawValue === 'true' ? true : rawValue === 'false' ? false : rawValue
  const f = op(field, operator, value)
  return not ? (row) => !f(row) : f
}

export interface EvalCall { table: string; method: string; args: unknown[] }

export function createEvalDb(seed: Record<string, Row[]> = {}, options: EvalDbOptions = {}) {
  const tables: Record<string, Row[]> = JSON.parse(JSON.stringify(seed))
  const calls: EvalCall[] = []

  type Embed = { alias: string; table?: string; json?: string }
  function parseSelect(cols: string): Embed[] {
    return splitTop(cols).map((c) => c.trim()).flatMap((c): Embed[] => {
      const embed = /^(\w+):(\w+)(?:!\w+)?\(([\s\S]*)\)$/.exec(c)
      if (embed) return [{ alias: embed[1], table: embed[2] }]
      const json = /^(\w+):(\w+->.+)$/.exec(c)
      if (json) return [{ alias: json[1], json: json[2] }]
      return []
    })
  }

  function builder(table: string) {
    const state = {
      filters: [] as Filter[],
      order: [] as Array<{ field: string; ascending: boolean; nullsFirst: boolean }>,
      range: undefined as [number, number] | undefined,
      limit: undefined as number | undefined,
      count: false,
      single: false as false | 'single' | 'maybe',
      embeds: [] as Array<{ alias: string; table?: string; json?: string }>,
    }
    const enrich = (row: Row): Row => {
      const out = { ...row }
      for (const e of state.embeds) {
        if (e.table) {
          const fk = row[`${e.alias}_id`]
          out[e.alias] = fk ? ((tables[e.table] ?? []).find((r) => r.id === fk) ?? null) : null
        } else if (e.json) out[e.alias] = valueOf(row, e.json)
      }
      return out
    }
    const execute = () => {
      let rows = (tables[table] ?? []).map(enrich).filter((r) => state.filters.every((f) => f(r)))
      const count = rows.length
      if (state.order.length) {
        rows = rows.map((r, i) => ({ r, i })).sort((a, b) => {
          for (const o of state.order) {
            const va = valueOf(a.r, o.field), vb = valueOf(b.r, o.field)
            if (va === null && vb === null) continue
            if (va === null || vb === null) return (va === null ? 1 : -1) * (o.nullsFirst ? -1 : 1)
            const order = options.enums?.[o.field]
            const c = order ? order.indexOf(String(va)) - order.indexOf(String(vb)) : cmp(va, vb)
            if (c !== 0) return o.ascending ? c : -c
          }
          return a.i - b.i
        }).map((x) => x.r)
      }
      if (state.range) rows = rows.slice(state.range[0], state.range[1] + 1)
      if (state.limit !== undefined) rows = rows.slice(0, state.limit)
      if (state.single) {
        if (!rows.length) return state.single === 'maybe' ? { data: null, error: null } : { data: null, error: { message: 'no rows' } }
        return { data: rows[0], error: null }
      }
      return { data: rows, error: null, count: state.count ? count : null }
    }
    const q: any = {
      select(cols = '*', opts?: { count?: string }) { state.embeds = parseSelect(cols); if (opts?.count) state.count = true; calls.push({ table, method: 'select', args: [cols] }); return q },
      eq(f: string, v: unknown) { calls.push({ table, method: 'eq', args: [f, v] }); state.filters.push(op(f, 'eq', v)); return q },
      neq(f: string, v: unknown) { calls.push({ table, method: 'neq', args: [f, v] }); state.filters.push(op(f, 'neq', v)); return q },
      gt(f: string, v: unknown) { calls.push({ table, method: 'gt', args: [f, v] }); state.filters.push(op(f, 'gt', v)); return q },
      gte(f: string, v: unknown) { calls.push({ table, method: 'gte', args: [f, v] }); state.filters.push(op(f, 'gte', v)); return q },
      lt(f: string, v: unknown) { calls.push({ table, method: 'lt', args: [f, v] }); state.filters.push(op(f, 'lt', v)); return q },
      lte(f: string, v: unknown) { calls.push({ table, method: 'lte', args: [f, v] }); state.filters.push(op(f, 'lte', v)); return q },
      is(f: string, v: unknown) { calls.push({ table, method: 'is', args: [f, v] }); state.filters.push(op(f, 'is', v)); return q },
      in(f: string, v: unknown[]) { calls.push({ table, method: 'in', args: [f, v] }); state.filters.push(op(f, 'in', v)); return q },
      ilike(f: string, v: string) { calls.push({ table, method: 'ilike', args: [f, v] }); state.filters.push(op(f, 'ilike', v)); return q },
      like(f: string, v: string) { state.filters.push(op(f, 'like', v)); return q },
      contains(f: string, v: unknown) { state.filters.push((row) => jsonContains(valueOf(row, f), v)); return q },
      not(f: string, operator: string, v: unknown) { calls.push({ table, method: 'not', args: [f, operator, v] }); const g = op(f, operator, v); state.filters.push((row) => !g(row)); return q },
      or(s: string) { calls.push({ table, method: 'or', args: [s] }); state.filters.push(term(`or(${s})`)); return q },
      order(f: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}) { calls.push({ table, method: 'order', args: [f, opts] }); state.order.push({ field: f, ascending: opts.ascending !== false, nullsFirst: !!opts.nullsFirst }); return q },
      range(a: number, b: number) { state.range = [a, b]; return q },
      limit(n: number) { state.limit = n; return q },
      single() { state.single = 'single'; return q },
      maybeSingle() { state.single = 'maybe'; return q },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        try { return Promise.resolve(execute()).then(resolve, reject) } catch (e) { return Promise.reject(e).then(resolve, reject) }
      },
    }
    return q
  }

  return {
    tables,
    calls,
    from: (table: string) => builder(table),
    rpc: async () => ({ data: [], error: null }),
  }
}
