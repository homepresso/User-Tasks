/**
 * Query-protocol serialisation (form-encoded `Action=…&Version=…` bodies).
 *
 * Callers pass structured JSON with AWS member names; this flattens it the
 * way each protocol expects:
 *
 *   ec2   lists  → Name.1, Name.2           objects → Name.Member
 *         { Filter: [{ Name: 'tag:env', Value: ['prod'] }] }
 *           → Filter.1.Name=tag:env&Filter.1.Value.1=prod
 *   query lists  → Name.member.1             objects → Name.Member
 *         { Tags: [{ Key: 'env', Value: 'prod' }] }
 *           → Tags.member.1.Key=env&Tags.member.1.Value=prod
 *
 * Keys that already contain dots are taken as flattened names. Booleans are
 * sent as true/false; null / undefined / '' values are skipped.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

// Pure (no server imports): the action catalogue reaches the browser via the connector registry.

export type QueryStyle = 'ec2' | 'query'

export function flattenQueryParams(params: Record<string, unknown>, style: QueryStyle): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (prefix: string, value: unknown) => {
    if (value === null || value === undefined || value === '') return
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(style === 'ec2' ? `${prefix}.${index + 1}` : `${prefix}.member.${index + 1}`, item))
      return
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(`${prefix}.${k}`, v)
      return
    }
    out[prefix] = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value)
  }
  for (const [k, v] of Object.entries(params)) walk(k, v)
  return out
}

/** `{ env: 'prod' }` or `[{ Key, Value }]` → `[{ Key, Value }]` (AWS tag lists). */
export function tagList(value: unknown, keyName = 'Key', valueName = 'Value'): Array<Record<string, string>> {
  if (value === null || value === undefined || value === '') return []
  let v: unknown = value
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { throw new Error('Tags must be a JSON object such as {"env":"prod"}') }
  }
  if (Array.isArray(v)) {
    return v.map((t: any) => ({ [keyName]: String(t?.Key ?? t?.key ?? ''), [valueName]: String(t?.Value ?? t?.value ?? '') }))
  }
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).map(([k, val]) => ({ [keyName]: k, [valueName]: String(val ?? '') }))
  }
  throw new Error('Tags must be a JSON object such as {"env":"prod"}')
}

/** `[{ Key, Value }]` / `[{ key, value }]` → `{ Key: Value }`. */
export function tagMap(list: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(list)) return out
  for (const t of list as any[]) {
    const k = t?.Key ?? t?.key
    if (typeof k === 'string') out[k] = String(t?.Value ?? t?.value ?? '')
  }
  return out
}
