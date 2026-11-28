/**
 * Clamp a value to a max serialized size for storage (log rows, persisted node
 * outputs). Values that fit are returned as-is (same reference); larger ones
 * become `{ _truncated: true, _original_size, preview }` with the first
 * `maxBytes` characters of the JSON.
 */
export function truncateForStorage(value: unknown, maxBytes = 64 * 1024): unknown {
  if (value == null) return value
  try {
    const s = typeof value === 'string' ? value : JSON.stringify(value)
    if (s === undefined || s.length <= maxBytes) return value
    return {
      _truncated: true,
      _original_size: s.length,
      preview: s.slice(0, maxBytes),
    }
  } catch {
    return { _truncated: true, _error: 'serialize failed' }
  }
}

/**
 * PostgreSQL cannot store the NUL character: jsonb refuses "\u0000"
 * ("unsupported Unicode escape sequence", 22P05) and text refuses the byte
 * ("invalid byte sequence for encoding UTF8: 0x00", 22021). A write that
 * carries one — a response body, a decoded file, a pasted value — fails as
 * a whole.
 */
export function isNulCharacterError(error: { message?: string | null; code?: string | null; details?: string | null } | null | undefined): boolean {
  if (!error) return false
  if (error.code === '22P05') return true
  const text = `${error.message ?? ''} ${error.details ?? ''}`
  return /unsupported Unicode escape sequence|\\u0000 cannot be converted to text|invalid byte sequence for encoding "UTF8": 0x00/i.test(text)
}

/**
 * A copy of a JSON value with every NUL character removed from its strings
 * and keys (same reference when there is none). Non-plain objects (dates,
 * buffers) are left as they are.
 */
export function withoutNulCharacters<T>(value: T): T {
  if (typeof value === 'string') return (value.includes('\u0000') ? value.replaceAll('\u0000', '') : value) as T
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const next = withoutNulCharacters(value[i])
      if (next !== value[i]) (out ??= value.slice())[i] = next
    }
    return (out ?? value) as T
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const nextKey = key.includes('\u0000') ? key.replaceAll('\u0000', '') : key
      const next = withoutNulCharacters(item)
      if (nextKey !== key || next !== item) changed = true
      out[nextKey] = next
    }
    return (changed ? out : value) as T
  }
  return value
}
