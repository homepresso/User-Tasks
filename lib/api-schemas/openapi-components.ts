/**
 * Hoists repeated JSON Schema subtrees of an OpenAPI document into
 * `components/schemas` and replaces every occurrence with a `$ref`.
 *
 * zod → JSON Schema inlines every schema at every use, so large shared
 * shapes (app specs, widget configs, workflow definitions, form layouts…)
 * were repeated across hundreds of request/response bodies and the document
 * outgrew Vercel's 20 MB static-body limit. This pass is purely structural:
 *
 *   - subtrees are identified by a content hash (key order included), ignoring
 *     a top-level `description`, which stays beside the `$ref` (OpenAPI 3.1);
 *   - only subtrees at least MIN_SIZE characters long (minified) that occur at
 *     least twice are hoisted; a component left with a single reference after
 *     hoisting (it only ever appeared inside another hoisted subtree) is
 *     inlined back;
 *   - the roots of request and response bodies stay inline (the CLI reads a
 *     request body's top-level `properties`), parameters are not touched;
 *   - names come from where a subtree occurs (property names along the schema
 *     path): the shortest unambiguous suffix of that path, falling back to the
 *     operationId-qualified path, so they are stable and readable; components
 *     are emitted in name order.
 *
 * Output is deterministic for a given input document.
 */

import { createHash } from 'node:crypto'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }

/** Hoist only subtrees at least this long (minified JSON characters). */
const MIN_SIZE = 200
const REF_PREFIX = '#/components/schemas/'

/** Keywords whose value is a schema. */
const SCHEMA_KEYS = ['additionalProperties', 'items', 'not', 'if', 'then', 'else', 'contains', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema'] as const
/** Keywords whose value is an array of schemas. */
const SCHEMA_ARRAY_KEYS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const
/** Keywords whose value is a map of name → schema. */
const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', 'dependentSchemas', '$defs'] as const

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

interface Info {
  /** Hash of the node without its top-level description. */
  core: string
  /** Minified length of the node without its top-level description. */
  size: number
}

interface Candidate {
  count: number
  /** Schema path segments of the first occurrence (document order). */
  path: string[]
  /** operationId-qualified path of the first occurrence. */
  qualified: string[]
}

/** A schema location to walk: the node plus the name context for its subtrees. */
interface Root {
  schema: JsonObject
  qualified: string[]
}

function hash(text: string): string {
  return createHash('sha1').update(text).digest('base64')
}

/** Child schema slots of a schema node: [keyword, child key | index | null, child]. */
function* children(node: JsonObject): Generator<[string, string | number | null, JsonObject]> {
  for (const key of SCHEMA_KEYS) {
    const child = node[key]
    if (isObject(child)) yield [key, null, child]
  }
  for (const key of SCHEMA_ARRAY_KEYS) {
    const list = node[key]
    if (Array.isArray(list)) for (let i = 0; i < list.length; i++) if (isObject(list[i])) yield [key, i, list[i] as JsonObject]
  }
  for (const key of SCHEMA_MAP_KEYS) {
    const map = node[key]
    if (isObject(map)) for (const [name, child] of Object.entries(map)) if (isObject(child)) yield [key, name, child]
  }
}

/** Name segment for a child slot. */
function segment(keyword: string, key: string | number | null): string | null {
  if (keyword === 'properties' || keyword === 'patternProperties' || keyword === 'dependentSchemas' || keyword === '$defs') return String(key)
  if (keyword === 'items') return 'item'
  if (keyword === 'additionalProperties') return 'value'
  if (keyword === 'prefixItems') return `item${key}`
  if (keyword === 'anyOf' || keyword === 'oneOf' || keyword === 'allOf') return `option${key}`
  return keyword
}

function stripDescription(node: JsonObject): JsonObject {
  if (!('description' in node)) return node
  const { description: _description, ...rest } = node
  return rest
}

/** Minified JSON with the node's direct schema children replaced by their hashes. */
function shallowKey(node: JsonObject, info: Map<JsonObject, Info>): string {
  const replaced = new Set<JsonObject>()
  for (const [, , child] of children(node)) replaced.add(child)
  return JSON.stringify(node, function (this: unknown, _key: string, value: Json) {
    if (isObject(value) && replaced.has(value) && value !== node) {
      const childInfo = info.get(value)!
      const description = value.description
      return { '#': childInfo.core, ...(description !== undefined ? { d: description } : {}) }
    }
    return value
  })
}

export function hoistSharedSchemas(roots: Root[], existing: Record<string, Json>): Record<string, Json> {
  const info = new Map<JsonObject, Info>()
  const candidates = new Map<string, Candidate>()

  // Pass 1: hash every schema node bottom-up, count occurrences by core hash.
  const measure = (node: JsonObject): Info => {
    const cached = info.get(node)
    if (cached) return cached
    for (const [, , child] of children(node)) measure(child)
    const core = stripDescription(node)
    const result: Info = { core: hash(shallowKey(core, info)), size: JSON.stringify(core).length }
    info.set(node, result)
    return result
  }

  const count = (node: JsonObject, path: string[], qualified: string[], isRoot: boolean) => {
    const nodeInfo = measure(node)
    if (!isRoot && nodeInfo.size >= MIN_SIZE) {
      const existingCandidate = candidates.get(nodeInfo.core)
      if (existingCandidate) existingCandidate.count++
      else candidates.set(nodeInfo.core, { count: 1, path, qualified })
    }
    for (const [keyword, key, child] of children(node)) {
      const seg = segment(keyword, key)
      count(child, seg ? [...path, seg] : path, seg ? [...qualified, seg] : qualified, false)
    }
  }
  for (const root of roots) count(root.schema, [], root.qualified, true)

  const hoisted = new Map<string, Candidate>()
  for (const [core, candidate] of candidates) if (candidate.count >= 2) hoisted.set(core, candidate)

  // Names: the shortest path suffix (1–3 segments) no other hoisted subtree
  // shares, else the operationId-qualified path. Independent of visit order.
  const names = new Map<string, string>()
  const taken = new Set(Object.keys(existing))
  const suffix = (path: string[], n: number) => toName(path.slice(-n))
  const suffixCounts = [1, 2, 3].map((n) => {
    const counts = new Map<string, number>()
    for (const candidate of hoisted.values()) {
      if (candidate.path.length < n) continue
      const name = suffix(candidate.path, n)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return counts
  })
  const sortedCores = [...hoisted.keys()].sort((a, b) => {
    const qa = toName(hoisted.get(a)!.qualified)
    const qb = toName(hoisted.get(b)!.qualified)
    return qa < qb ? -1 : qa > qb ? 1 : a < b ? -1 : a > b ? 1 : 0
  })
  for (const core of sortedCores) {
    const candidate = hoisted.get(core)!
    let name: string | undefined
    for (let n = 1; n <= 3 && !name; n++) {
      if (candidate.path.length < n) break
      const option = suffix(candidate.path, n)
      if (suffixCounts[n - 1].get(option) === 1 && !taken.has(option)) name = option
    }
    if (!name) {
      name = toName(candidate.qualified)
      let unique = name
      for (let i = 2; taken.has(unique); i++) unique = `${name}${i}`
      name = unique
    }
    taken.add(name)
    names.set(core, name)
  }

  // Pass 2: rebuild bottom-up, replacing hoisted subtrees by $refs.
  const components = new Map<string, JsonObject>()
  const transform = (node: JsonObject, isRoot: boolean): JsonObject => {
    const out: JsonObject = {}
    const slots = new Map<Json, Json>()
    for (const [, , child] of children(node)) slots.set(child, transform(child, false))
    for (const [key, value] of Object.entries(node)) {
      if ((SCHEMA_KEYS as readonly string[]).includes(key) && isObject(value)) out[key] = slots.get(value) ?? value
      else if ((SCHEMA_ARRAY_KEYS as readonly string[]).includes(key) && Array.isArray(value)) out[key] = value.map((item) => slots.get(item) ?? item)
      else if ((SCHEMA_MAP_KEYS as readonly string[]).includes(key) && isObject(value)) {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, slots.get(child) ?? child]))
      } else out[key] = value
    }
    if (isRoot) return out
    const name = names.get(info.get(node)!.core)
    if (!name) return out
    if (!components.has(name)) components.set(name, stripDescription(out))
    const description = node.description
    return description !== undefined ? { $ref: REF_PREFIX + name, description } : { $ref: REF_PREFIX + name }
  }
  const rebuilt = roots.map((root) => transform(root.schema, true))

  // Pass 3: inline components referenced only once.
  const refCounts = new Map<string, number>()
  const tally = (value: Json) => {
    if (Array.isArray(value)) value.forEach(tally)
    else if (isObject(value)) {
      const ref = value.$ref
      if (typeof ref === 'string' && ref.startsWith(REF_PREFIX)) {
        const name = ref.slice(REF_PREFIX.length)
        refCounts.set(name, (refCounts.get(name) ?? 0) + 1)
      }
      Object.values(value).forEach(tally)
    }
  }
  rebuilt.forEach(tally)
  components.forEach(tally)
  const single = new Set([...components.keys()].filter((name) => refCounts.get(name) === 1))
  const inline = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(inline)
    if (!isObject(value)) return value
    const ref = value.$ref
    if (typeof ref === 'string' && ref.startsWith(REF_PREFIX) && single.has(ref.slice(REF_PREFIX.length))) {
      const target = inline(components.get(ref.slice(REF_PREFIX.length))!) as JsonObject
      const { $ref: _ref, ...siblings } = value
      return { ...target, ...siblings }
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, inline(child)]))
  }

  // Write back into the roots (in place, so callers keep their references).
  roots.forEach((root, i) => {
    const replaced = inline(rebuilt[i]) as JsonObject
    for (const key of Object.keys(root.schema)) delete root.schema[key]
    Object.assign(root.schema, replaced)
  })

  const result: Record<string, Json> = { ...existing }
  for (const name of [...components.keys()].filter((n) => !single.has(n)).sort()) {
    result[name] = inline(components.get(name)!)
  }
  return result
}

/** Path segments → a component name (OpenAPI allows [A-Za-z0-9._-]). */
function toName(segments: string[]): string {
  const name = segments
    .map((s) => s.replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : '')))
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('')
  return name || 'Schema'
}
