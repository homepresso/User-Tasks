/**
 * Input coercion and pagination shared by the AWS action catalogue.
 *
 * Workflow values arrive as strings as often as typed values (a mapped
 * variable, a form field), so list / object / boolean inputs accept JSON
 * text, comma-separated text and native values alike.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionInput } from './types'
import type { AwsRequest } from '../client'

export const PAGE_INPUTS: AwsActionInput[] = [
  { name: 'page_size', type: 'number', required: false, description: 'Items per page (AWS maximum applies)' },
  { name: 'next_token', type: 'string', required: false, description: 'Token from a previous call\'s next_token to fetch the next page' },
  { name: 'all_pages', type: 'boolean', required: false, description: 'Follow next_token until the end (hard cap: 20 pages / 2,000 items; truncated = true when hit)', defaultValue: 'false' },
]

export const DRY_RUN_INPUT: AwsActionInput = {
  name: 'dry_run', type: 'boolean', required: false, defaultValue: 'false',
  description: 'Check permissions and parameters without making the change (returns dry_run and would_succeed)',
}

export const REGION_INPUT: AwsActionInput = {
  name: 'region', type: 'string', required: false, description: 'Region for this call (default: the connector region)',
}

export const MAX_PAGES = 20
export const MAX_ITEMS = 2000

export function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

export function str(value: unknown): string | undefined {
  if (isEmpty(value)) return undefined
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value).trim() || undefined
}

export function reqStr(value: unknown, name: string): string {
  const s = str(value)
  if (!s) throw new Error(`Input "${name}" is required`)
  return s
}

export function num(value: unknown, name = 'value'): number | undefined {
  if (isEmpty(value)) return undefined
  const n = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isFinite(n)) throw new Error(`Input "${name}" must be a number`)
  return n
}

export function int(value: unknown, name = 'value'): number | undefined {
  const n = num(value, name)
  if (n === undefined) return undefined
  if (!Number.isInteger(n)) throw new Error(`Input "${name}" must be a whole number`)
  return n
}

export function bool(value: unknown): boolean | undefined {
  if (isEmpty(value)) return undefined
  if (typeof value === 'boolean') return value
  const s = String(value).trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(s)) return true
  if (['false', '0', 'no', 'off'].includes(s)) return false
  return undefined
}

/** Array input: native array, JSON array text, or comma / newline separated text. */
export function list(value: unknown): string[] {
  if (isEmpty(value)) return []
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v).trim())).filter(Boolean)
  const s = String(value).trim()
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s)
      if (Array.isArray(parsed)) return list(parsed)
    } catch { /* plain text */ }
  }
  return s.split(/[\n,]/).map((v) => v.trim()).filter(Boolean)
}

/** Array of objects input (JSON). */
export function objList(value: unknown, name: string): any[] {
  if (isEmpty(value)) return []
  let v = value
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { throw new Error(`Input "${name}" must be a JSON array`) }
  }
  if (!Array.isArray(v)) throw new Error(`Input "${name}" must be a JSON array`)
  return v
}

/** Object input: native object or JSON object text. */
export function obj(value: unknown, name: string): Record<string, any> | undefined {
  if (isEmpty(value)) return undefined
  let v = value
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { throw new Error(`Input "${name}" must be a JSON object`) }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Input "${name}" must be a JSON object`)
  return v as Record<string, any>
}

/** JSON document input kept as text (policies, templates): objects are serialised. */
export function jsonText(value: unknown, name: string): string | undefined {
  if (isEmpty(value)) return undefined
  if (typeof value === 'object') return JSON.stringify(value)
  const s = String(value).trim()
  try { JSON.parse(s) } catch { throw new Error(`Input "${name}" must be valid JSON`) }
  return s
}

/** EC2-style filters: `{ "instance-state-name": ["running"], "tag:env": "prod" }` or `[{ Name, Values }]`. */
export function ec2Filters(value: unknown): Array<{ Name: string; Value: string[] }> {
  if (isEmpty(value)) return []
  let v = value
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { throw new Error('Input "filters" must be a JSON object such as {"instance-state-name":["running"]}') }
  }
  if (Array.isArray(v)) return v.map((f: any) => ({ Name: String(f?.Name ?? f?.name ?? ''), Value: list(f?.Values ?? f?.Value ?? f?.values ?? []) }))
  if (v && typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, val]) => ({ Name: k, Value: list(val) }))
  throw new Error('Input "filters" must be a JSON object such as {"instance-state-name":["running"]}')
}

/** Drop undefined / empty values (AWS rejects empty strings for many members). */
export function compact<T extends Record<string, any>>(o: T): Partial<T> {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out as Partial<T>
}

export interface PageSpec {
  /** Request member carrying the token. */
  tokenIn: string
  /** Response member holding the next token (dotted path allowed). */
  tokenOut: string
  /** Request member for the page size (omit when the API has none). */
  limitIn?: string
  /** AWS maximum for the page size. */
  maxLimit?: number
  /** Items of one page. */
  items: (data: any) => any[]
}

function getPath(data: any, path: string): any {
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), data)
}

/**
 * Run a paged call: one page (page_size / next_token) or, with all_pages,
 * every page up to MAX_PAGES / MAX_ITEMS. Returns the items, next_token
 * (null at the end) and truncated.
 */
export async function paginate(
  ctx: AwsActionContext,
  v: Record<string, any>,
  page: PageSpec,
  request: (extra: Record<string, unknown>) => AwsRequest,
): Promise<{ items: any[]; next_token: string | null; truncated: boolean; last: any }> {
  const all = bool(v.all_pages) === true
  let token = str(v.next_token)
  let size = int(v.page_size, 'page_size')
  if (size !== undefined && page.maxLimit) size = Math.min(Math.max(1, size), page.maxLimit)
  const items: any[] = []
  let last: any = null
  for (let pageNo = 1; ; pageNo++) {
    const extra: Record<string, unknown> = {}
    if (token) extra[page.tokenIn] = token
    if (size !== undefined && page.limitIn) extra[page.limitIn] = size
    const res = await ctx.call(request(extra))
    last = res.data
    items.push(...page.items(res.data))
    const next = getPath(res.data, page.tokenOut)
    token = typeof next === 'string' && next ? next : undefined
    if (!all || !token) return { items, next_token: token ?? null, truncated: false, last }
    if (pageNo >= MAX_PAGES || items.length >= MAX_ITEMS) return { items, next_token: token, truncated: true, last }
  }
}
