/**
 * Safe dotted-path access for paths that come from users or packages
 * (pen test 2026-12-09 IMP-1: a package requirement's `target.path` of
 * `['__proto__', 'x']` wrote `Object.prototype.x` in the server process).
 *
 * The one rule: a path is an array of segments, each a string that is not
 * `__proto__`, `prototype` or `constructor`, or a non-negative integer; and
 * every step reads and writes OWN properties only, so nothing is ever looked
 * up on (or written through) a prototype. Use these helpers for every setter
 * fed by user or package data; __tests__/safe-path.test.ts scans for others.
 */

export type PathSegment = string | number

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])

export function isSafePathSegment(seg: unknown): seg is PathSegment {
  if (typeof seg === 'number') return Number.isSafeInteger(seg) && seg >= 0
  return typeof seg === 'string' && !FORBIDDEN.has(seg)
}

/** True when `path` is a non-empty array of safe segments (at most `maxDepth`). */
export function isSafePath(path: unknown, maxDepth = 64): path is PathSegment[] {
  return Array.isArray(path) && path.length > 0 && path.length <= maxDepth && path.every(isSafePathSegment)
}

export class UnsafePathError extends Error {
  constructor(path: unknown) {
    super(`Unsafe property path: ${JSON.stringify(path)?.slice(0, 200)}`)
    this.name = 'UnsafePathError'
  }
}

export function assertSafePath(path: unknown): asserts path is PathSegment[] {
  if (!isSafePath(path)) throw new UnsafePathError(path)
}

const isContainer = (value: unknown): value is Record<string | number, unknown> => value !== null && typeof value === 'object'
const own = (node: object, key: PathSegment) => Object.prototype.hasOwnProperty.call(node, key)

/** The value at `path` (own properties only); undefined when absent or the path is unsafe. */
export function safePathGet(root: unknown, path: readonly unknown[]): unknown {
  if (!Array.isArray(path) || !path.every(isSafePathSegment)) return undefined
  let node: unknown = root
  for (const seg of path as PathSegment[]) {
    if (!isContainer(node) || !own(node, seg)) return undefined
    node = node[seg]
  }
  return node
}

function define(node: Record<string | number, unknown>, key: PathSegment, value: unknown) {
  // A plain assignment would hit a setter inherited from the prototype; define the own property.
  Object.defineProperty(node, key, { value, writable: true, enumerable: true, configurable: true })
}

/**
 * Set `value` at `path`, creating containers (an array when the next segment
 * is a number, else a plain object) where the path is missing or not an
 * object. `undefined` deletes the leaf, and creates nothing on the way.
 * Throws UnsafePathError for an unsafe path or a non-object root.
 */
export function safePathSet(root: unknown, path: readonly unknown[], value: unknown): void {
  assertSafePath(path)
  if (!isContainer(root)) throw new UnsafePathError(path)
  let node = root
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]
    const child = own(node, seg) ? node[seg] : undefined
    if (!isContainer(child)) {
      if (value === undefined) return
      const created = typeof path[i + 1] === 'number' ? [] : {}
      define(node, seg, created)
      node = created as Record<string | number, unknown>
    } else {
      node = child
    }
  }
  const leaf = path[path.length - 1]
  if (value === undefined) {
    if (own(node, leaf)) delete node[leaf]
  } else {
    define(node, leaf, value)
  }
}
