/**
 * Options for a prompt's "reference" picker (lib/apps/schema-base.ts
 * promptFieldSchema.options_reference): the API reference is read through
 * the shared widget read path (read-only, View integrations or the field's
 * Allow app viewers, integration grants, declared inputs, cache) — and only
 * as a prompt field SAVED on the page / app (its config is taken from the
 * saved page, never from the request). The typed search is {{page.q}}.
 */

import { ServiceError, type ServiceContext } from './context'
import { getApp, getPresentedPage, type PreviewOptions } from './apps'
import { readReferenceSource } from './app-reference-source'

/* eslint-disable @typescript-eslint/no-explicit-any -- saved configs are walked as JSON */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const PROMPT_OPTIONS_MAX = 200

/** The saved prompt field (kind reference) with this name and reference, anywhere in a saved config. */
export function findReferenceField(node: unknown, name: string, referenceId: string, depth = 0): any | null {
  if (!node || typeof node !== 'object' || depth > 12) return null
  if (Array.isArray(node)) { for (const n of node) { const f = findReferenceField(n, name, referenceId, depth + 1); if (f) return f } return null }
  const o = node as Record<string, any>
  // A prompt field (name), a page filter (id) or an Input widget (variable) with this picker.
  if (o.options_reference?.reference_id === referenceId && ((o.kind === 'reference' && o.name === name) || (typeof o.id === 'string' && o.id === name && o.kind === 'text') || (o.kind === 'reference' && o.variable === name))) return o
  for (const v of Object.values(o)) { const f = findReferenceField(v, name, referenceId, depth + 1); if (f) return f }
  return null
}

export type ReferenceOption = { value: string; label: string; description?: string }
type OptionsReference = { value_field: string; label_field?: string | null; description_field?: string | null; reference_inputs?: Record<string, unknown> | null; exclude_blank?: boolean; exclude?: string[] | null }

/**
 * The paths a picker's options are read from when they are plain values or
 * several lists (value_field ".", results_paths): results_path, then each of
 * results_paths (at most 5 in all); null when the rows are objects at
 * results_path (the usual read).
 */
export function plainOptionPaths(o: { value_field: string; results_path?: string | null; results_paths?: string[] | null }): string[] | null {
  if (o.value_field !== '.' && !o.results_paths?.length) return null
  return [o.results_path ?? '', ...(o.results_paths ?? [])].slice(0, 5)
}

/** The items at those paths, in order (a list is spread; one value is one item). */
export function itemsAt(extras: Record<string, unknown> | undefined, paths: readonly string[]): unknown[] {
  return paths.flatMap((p) => { const v = extras?.[p]; return Array.isArray(v) ? v : v === null || v === undefined ? [] : [v] }).slice(0, 1000)
}

/**
 * The picker's options from the reference's rows: value, label (label_field,
 * else the value) and an optional second line (description_field; omitted
 * when blank or the same as the label), each capped at 200 characters. A
 * search the reference doesn't take ({{page.q}} unused) narrows the list here,
 * matching the label, value or description.
 */
export function mapReferenceOptions(records: readonly unknown[], o: OptionsReference, q?: string | null): ReferenceOption[] {
  const text = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? String((v as any).label ?? (v as any).name ?? JSON.stringify(v)) : String(v))
  // "." is the item itself (a list of plain values: strings, numbers).
  const pick = (r: any, path: string) => (path === '.' ? r : path.split('.').reduce((v: any, k) => (v == null || k === '__proto__' ? undefined : v[k]), r))
  let options: ReferenceOption[] = records.map((r) => {
    const value = text(pick(r, o.value_field)).slice(0, 200)
    const label = text(pick(r, o.label_field || o.value_field)).slice(0, 200)
    const description = o.description_field ? text(pick(r, o.description_field)).trim().slice(0, 200) : ''
    return description && description !== label ? { value, label, description } : { value, label }
  }).filter((x) => x.value)
  // exclude_blank: nothing but spaces / punctuation (", " from an empty city and state); exclude: listed values.
  if (o.exclude_blank) options = options.filter((x) => /[\p{L}\p{N}]/u.test(x.value) && /[\p{L}\p{N}]/u.test(x.label))
  if (o.exclude?.length) { const drop = new Set(o.exclude.map((v) => v.trim().toLowerCase())); options = options.filter((x) => !drop.has(x.value.trim().toLowerCase()) && !drop.has(x.label.trim().toLowerCase())) }
  // Merged lists (results_paths) may repeat a value: the first one wins.
  const seen = new Set<string>()
  options = options.filter((x) => (seen.has(x.value) ? false : (seen.add(x.value), true)))
  const term = String(q ?? '').trim().toLowerCase()
  if (term && !JSON.stringify(o.reference_inputs ?? {}).includes('{{page.q}}')) options = options.filter((x) => `${x.label} ${x.value} ${x.description ?? ''}`.toLowerCase().includes(term))
  return options
}

export async function promptOptions(ctx: ServiceContext, input: { app: string; page: string; field: string; reference_id: string; q?: string | null; filters?: Record<string, unknown>; draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null }): Promise<{ options: ReferenceOption[]; truncated: boolean }> {
  if (ctx.authKind !== 'session') throw ServiceError.forbidden('App prompts act as the signed-in person')
  if (!UUID_RE.test(input.reference_id)) throw ServiceError.validation('Unknown reference')
  const preview: PreviewOptions = { draft: !!input.draft, as_role: input.as_role ?? null }
  const page = await getPresentedPage(ctx, input.app, input.page, preview)
  let field = findReferenceField(page.layout, input.field, input.reference_id) ?? findReferenceField((page as any).filters ?? [], input.field, input.reference_id)
  if (!field) {
    const app = await getApp(ctx, input.app, { version: preview.draft ? 'draft' : 'published' }).catch(() => null)
    field = app ? findReferenceField((app as any).rules, input.field, input.reference_id) : null
  }
  if (!field) throw ServiceError.notFound('This picker is not on the page')
  const o = field.options_reference
  const q = String(input.q ?? '').trim().slice(0, 100)
  const read = await readReferenceSource(ctx, {
    reference_id: o.reference_id, reference_inputs: o.reference_inputs ?? {}, results_path: o.results_path ?? null, allow_viewers: !!o.allow_viewers, cache_ttl_s: 60,
  }, { filters: (input.filters ?? {}) as never, widgetKey: `${input.app}:${input.page}:prompt:${input.field}`, preview: !!input.draft }, { cap: 1000, page: { q }, ...(plainOptionPaths(o) ? { alsoPaths: plainOptionPaths(o)! } : {}) })
  if ('type' in read) return { options: [], truncated: false }
  const paths = plainOptionPaths(o)
  const options = mapReferenceOptions(paths ? itemsAt(read.extras as Record<string, unknown> | undefined, paths) : read.records, o, q)
  return { options: options.slice(0, PROMPT_OPTIONS_MAX), truncated: options.length > PROMPT_OPTIONS_MAX || read.truncated }
}

/* ── Token chips from a reference (prompt field tokens_reference) ────── */

/** The saved prompt field with this name whose tokens_reference reads this reference, anywhere in a saved config. */
function findTokensField(node: unknown, name: string, referenceId: string, depth = 0): any | null {
  if (!node || typeof node !== 'object' || depth > 12) return null
  if (Array.isArray(node)) { for (const v of node) { const f = findTokensField(v, name, referenceId, depth + 1); if (f) return f } return null }
  const o = node as Record<string, any>
  if (o.name === name && o.tokens_reference?.reference_id === referenceId) return o
  for (const v of Object.values(o)) { const f = findTokensField(v, name, referenceId, depth + 1); if (f) return f }
  return null
}

/** Rows → token chips: token_field (wrapped in {{ }} unless it already is), label_field (default the token), distinct, at most 80. */
export function mapTokens(records: readonly unknown[], o: { token_field: string; label_field?: string | null }): Array<{ token: string; label: string }> {
  const pick = (r: any, path: string) => (path === '.' ? r : path.split('.').reduce((v: any, k) => (v == null || k === '__proto__' ? undefined : v[k]), r))
  const seen = new Set<string>()
  const out: Array<{ token: string; label: string }> = []
  for (const r of records) {
    const raw = pick(r, o.token_field)
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'object') continue
    const name = String(raw).trim().slice(0, 100)
    const token = /^\{\{.*\}\}$/.test(name) ? name : `{{${name}}}`
    if (seen.has(token)) continue
    seen.add(token)
    const bare = name.replace(/^\{\{\s*|\s*\}\}$/g, '')
    const fromField = o.label_field ? pick(r, o.label_field) : null
    const label = (fromField !== null && fromField !== undefined && fromField !== '' ? String(fromField) : bare).slice(0, 60)
    out.push({ token, label: label || name })
    if (out.length >= 80) break
  }
  return out
}

/** A prompt field's token chips from its saved tokens_reference, read with the prompt's current values ({{prompt.x}}). */
export async function promptTokens(ctx: ServiceContext, input: { app: string; page: string; field: string; reference_id: string; values?: Record<string, string>; filters?: Record<string, unknown>; draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null }): Promise<{ tokens: Array<{ token: string; label: string }> }> {
  if (ctx.authKind !== 'session') throw ServiceError.forbidden('App prompts act as the signed-in person')
  if (!UUID_RE.test(input.reference_id)) throw ServiceError.validation('Unknown reference')
  const preview: PreviewOptions = { draft: !!input.draft, as_role: input.as_role ?? null }
  const page = await getPresentedPage(ctx, input.app, input.page, preview)
  let field = findTokensField(page.layout, input.field, input.reference_id)
  if (!field) {
    const app = await getApp(ctx, input.app, { version: preview.draft ? 'draft' : 'published' }).catch(() => null)
    field = app ? findTokensField((app as any).rules, input.field, input.reference_id) : null
  }
  if (!field) throw ServiceError.notFound('These tokens are not on the page')
  const o = field.tokens_reference
  const values = Object.fromEntries(Object.entries(input.values ?? {}).slice(0, 30).map(([k, v]) => [k, String(v ?? '').slice(0, 4000)]))
  const { previewReferenceInputs } = await import('@/lib/apps/prompt-preview')
  const mapped = previewReferenceInputs(o.reference_inputs ?? {}, { prompt: values, row: null })
  const read = await readReferenceSource(ctx, {
    reference_id: o.reference_id, reference_inputs: mapped.inputs, results_path: o.results_path ?? null, allow_viewers: !!o.allow_viewers, cache_ttl_s: 60,
  }, { filters: { ...(input.filters ?? {}), ...mapped.filters } as never, widgetKey: `${input.app}:${input.page}:prompt-tokens:${input.field}`, preview: !!input.draft }, { cap: 500 })
  if ('type' in read) return { tokens: [] }
  return { tokens: mapTokens(read.records, o) }
}
