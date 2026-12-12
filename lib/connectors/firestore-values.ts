/**
 * Firestore REST typed values ⇄ plain JSON, so callers can write
 * {"name": "Ada", "age": 36} instead of
 * {"fields": {"name": {"stringValue": "Ada"}, "age": {"integerValue": "36"}}}.
 *
 * Pure: meant for a request/response transform on the Firebase connector
 * (request_config._transform 'firestore'; see the connector audit notes).
 */

export type FirestoreValue = Record<string, unknown>

export const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/

export interface ToFirestoreOptions {
  /** ISO-8601 strings become timestamps (otherwise only {"$timestamp": "..."} does). */
  timestamps?: boolean
  /** projects/<p>/databases/<d>/documents: lets {"$reference": "users/alice"} name a document by its path. */
  documentRoot?: string
}

/**
 * Typed values plain JSON cannot say, as one-key objects:
 * {"$timestamp": "2026-12-01T10:00:00Z"}, {"$reference": "users/alice"},
 * {"$geopoint": {"latitude": 1, "longitude": 2}}, {"$bytes": "<base64>"}.
 */
function typedSpecial(value: Record<string, unknown>, opts: ToFirestoreOptions): FirestoreValue | null {
  const keys = Object.keys(value)
  if (keys.length !== 1 || !keys[0].startsWith('$')) return null
  const v = value[keys[0]]
  switch (keys[0]) {
    case '$timestamp': {
      const iso = v instanceof Date ? v.toISOString() : typeof v === 'number' ? new Date(v).toISOString() : String(v ?? '')
      if (!ISO_TIMESTAMP.test(iso)) throw new Error(`$timestamp must be an ISO-8601 date-time, e.g. 2026-12-01T10:00:00Z (got "${iso.slice(0, 40)}")`)
      return { timestampValue: iso }
    }
    case '$reference': {
      const ref = String(v ?? '').replace(/^\/+|\/+$/g, '')
      if (!ref || ref.split('/').some((s) => !s || s === '.' || s === '..')) throw new Error('$reference must be a document path such as users/alice')
      if (ref.startsWith('projects/')) return { referenceValue: ref }
      if (!opts.documentRoot) throw new Error('$reference needs the full document name (projects/…/documents/…) here')
      return { referenceValue: `${opts.documentRoot}/${ref}` }
    }
    case '$geopoint': {
      const g = (v ?? {}) as Record<string, unknown>
      const latitude = Number(g.latitude ?? g.lat)
      const longitude = Number(g.longitude ?? g.lng ?? g.lon)
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error('$geopoint needs numeric latitude and longitude')
      return { geoPointValue: { latitude, longitude } }
    }
    case '$bytes':
      return { bytesValue: String(v ?? '') }
    default:
      return null
  }
}

export function toFirestoreValue(value: unknown, opts: ToFirestoreOptions = {}): FirestoreValue {
  if (value === null || value === undefined) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Firestore values must be finite numbers')
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  }
  if (typeof value === 'bigint') return { integerValue: value.toString() }
  if (typeof value === 'string') {
    if (opts.timestamps && ISO_TIMESTAMP.test(value)) return { timestampValue: value }
    return { stringValue: value }
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (Array.isArray(value)) return { arrayValue: { values: value.map((v) => toFirestoreValue(v, opts)) } }
  if (typeof value === 'object') {
    const special = typedSpecial(value as Record<string, unknown>, opts)
    if (special) return special
    return { mapValue: { fields: toFirestoreFields(value as Record<string, unknown>, opts) } }
  }
  throw new Error(`Unsupported value type ${typeof value}`)
}

export function toFirestoreFields(obj: Record<string, unknown>, opts: ToFirestoreOptions = {}): Record<string, FirestoreValue> {
  const out: Record<string, FirestoreValue> = {}
  for (const [k, v] of Object.entries(obj ?? {})) if (v !== undefined) out[k] = toFirestoreValue(v, opts)
  return out
}

export function fromFirestoreValue(value: FirestoreValue | null | undefined): unknown {
  if (!value || typeof value !== 'object') return null
  if ('nullValue' in value) return null
  if ('booleanValue' in value) return Boolean(value.booleanValue)
  if ('integerValue' in value) {
    const n = Number(value.integerValue)
    return Number.isSafeInteger(n) ? n : String(value.integerValue)
  }
  if ('doubleValue' in value) return Number(value.doubleValue)
  if ('stringValue' in value) return String(value.stringValue)
  if ('timestampValue' in value) return String(value.timestampValue)
  if ('bytesValue' in value) return String(value.bytesValue)
  if ('referenceValue' in value) return String(value.referenceValue)
  if ('geoPointValue' in value) return value.geoPointValue
  if ('arrayValue' in value) {
    const values = (value.arrayValue as { values?: FirestoreValue[] })?.values ?? []
    return values.map((v) => fromFirestoreValue(v))
  }
  if ('mapValue' in value) return fromFirestoreFields((value.mapValue as { fields?: Record<string, FirestoreValue> })?.fields)
  return null
}

export function fromFirestoreFields(fields: Record<string, FirestoreValue> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields ?? {})) out[k] = fromFirestoreValue(v)
  return out
}

/** A REST document → { id, path, data, createTime, updateTime }. */
export function fromFirestoreDocument(doc: { name?: string; fields?: Record<string, FirestoreValue>; createTime?: string; updateTime?: string }) {
  const name = String(doc?.name ?? '')
  const path = name.includes('/documents/') ? name.slice(name.indexOf('/documents/') + '/documents/'.length) : name
  return { id: path.split('/').pop() ?? '', path, data: fromFirestoreFields(doc?.fields), createTime: doc?.createTime, updateTime: doc?.updateTime }
}

/**
 * A REST document as one flat row for tables, pickers and lookups: the
 * document's fields as plain JSON plus _id, _path, _createTime and
 * _updateTime (underscore names never clash with the usual field names).
 */
export function firestoreRow(doc: { name?: string; fields?: Record<string, FirestoreValue>; createTime?: string; updateTime?: string }): Record<string, unknown> {
  const plain = fromFirestoreDocument(doc)
  return { _id: plain.id, _path: plain.path, ...plain.data, _createTime: plain.createTime ?? null, _updateTime: plain.updateTime ?? null }
}
