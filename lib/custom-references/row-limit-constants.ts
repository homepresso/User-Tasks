/** Row limit constants (no imports: safe in schemas and the browser). Rules: ./row-limits.ts. */

/** What a reference returns when its designer never set a row limit. */
export const DEFAULT_ROW_LIMIT = 1000
/** Rows a widget keeps from a reference without a row limit of its own (a connector / plain reference). */
export const REFERENCE_DEFAULT_WIDGET_ROWS = 1000
/** The Row limit presets the designer and the widget settings offer. */
export const ROW_LIMIT_PRESETS = [100, 500, 1000, 5000, 10_000, 25_000, 50_000] as const
/** Default of the workspace ceiling (instance limit references.max_rows_ceiling). */
export const DEFAULT_ROW_LIMIT_CEILING = 50_000
/** The highest the ceiling can be set to (the registry's max): the largest number a config may store. */
export const ROW_LIMIT_HARD_MAX = 200_000
/** Default of the read size cap (instance limit references.max_read_bytes). */
export const DEFAULT_READ_BYTES = 64 * 1024 * 1024
