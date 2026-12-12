/**
 * JSON size estimates for values already in memory (pure, client-safe).
 * Used by the reference read cache (entry sizes) and custom reference reads
 * (references.max_read_bytes).
 */

/**
 * Roughly how many bytes an answer holds (JSON length), without serialising it: long lists are
 * measured on an even sample of their items and scaled (a 1,000-row answer costs ~32 rows of work).
 */
export function approxBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'string') return value.length + 2
  if (typeof value !== 'object') return 8
  if (depth > 24) return 16
  if (Array.isArray(value)) {
    const n = value.length
    if (n <= 64) { let total = 2; for (const v of value) total += approxBytes(v, depth + 1) + 1; return total }
    let sample = 0
    const step = n / 32
    for (let i = 0; i < 32; i++) sample += approxBytes(value[Math.floor(i * step)], depth + 1) + 1
    return 2 + Math.ceil((sample / 32) * n)
  }
  let total = 2
  for (const k in value as Record<string, unknown>) {
    if (Object.prototype.hasOwnProperty.call(value, k)) total += k.length + 4 + approxBytes((value as Record<string, unknown>)[k], depth + 1)
  }
  return total
}
