/**
 * Reads every row a background job's query matches, in `id` keyset pages.
 *
 * One unpaged select is silently cut at the data API's max_rows (1,000 on
 * Supabase / PostgREST), with no ORDER BY — so past 1,000 matching rows a
 * sweep saw an arbitrary subset and the rest (due reminders, schedules,
 * escalations, SLA runs) were never processed. Without a cap (plain
 * PostgreSQL, DB_MAX_ROWS unset) the same select loaded the whole set into
 * memory at once.
 *
 * `build` returns a fresh filtered query each time (select + filters, no
 * order / limit); rows must carry `id`. Pages end at the first empty page,
 * not the first short one: the server's row cap may be below `pageSize`.
 * Keyset, not offset: rows the job changes while it runs cannot shift later
 * pages. A database error throws (never a partial list).
 *
 * `maxRows` (off by default) stops a read early with a warning. The sweeps
 * do not set it: they handle a page at a time, and rows past a ceiling would
 * be the same rows on every later sweep.
 */
export const JOB_PAGE_SIZE = 500

export async function* keysetPages<T extends { id: string }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a PostgREST filter builder of any table
  build: () => any,
  pageSize: number = JOB_PAGE_SIZE,
  maxRows: number = Number.POSITIVE_INFINITY,
): AsyncGenerator<T[], void, void> {
  let after: string | null = null
  let read = 0
  for (;;) {
    let query = build()
    if (after !== null) query = query.gt('id', after)
    const { data, error } = await query.order('id', { ascending: true }).limit(Math.min(pageSize, maxRows - read))
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as T[]
    if (!rows.length) return
    yield rows
    read += rows.length
    if (read >= maxRows) {
      console.warn(`[keyset-pages] stopped reading at ${read} rows (limit ${maxRows})`)
      return
    }
    after = String(rows[rows.length - 1].id)
  }
}

/** All rows of keysetPages (for sets that are small per row; prefer the generator when rows are processed one by one). */
export async function keysetAll<T extends { id: string }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
  build: () => any,
  pageSize: number = JOB_PAGE_SIZE,
  maxRows: number = Number.POSITIVE_INFINITY,
): Promise<T[]> {
  const out: T[] = []
  for await (const rows of keysetPages<T>(build, pageSize, maxRows)) out.push(...rows)
  return out
}

/** `values` in chunks (for `.in()` filters: 200 uuids ≈ 7.4 KB of URL). */
export function chunked<T>(values: T[], size = 200): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
  return out
}
