/**
 * ReDoS guard for user-supplied regular expressions (expression functions,
 * condition `matches`, the Regex node, form/field patterns, document search).
 * Workflow and rule authors can type any pattern, and JavaScript's
 * backtracking engine can take exponential time on patterns like `(a+)+$` —
 * one bad pattern would stall the worker running it.
 *
 * The check is deliberately conservative (pen test 2026-12-09 INJ-2, round 2):
 *  - pattern length cap;
 *  - star height above 1: a repeated group whose body already repeats
 *    without bound (`(a+)+`, `(\d*)*`, `(a|b+){2,}`);
 *  - overlapping alternation under a repeat: a repeated group (or a group
 *    inside one) whose alternatives can start with the same character, or
 *    one of which can match empty (`(a|a)*`, `(a|ab)*`, `(\d|[0-9a-f])+`,
 *    `(a|b?)+`);
 *  - at run time, compileUserRegex returns a guarded RegExp: every exec /
 *    test / match / replace / split / matchAll refuses a subject over the
 *    input cap and stops once the pattern has spent its time budget.
 * A single exec can't be interrupted in-process (JavaScript has no regex
 * timeout); the static checks reject the exponential shapes and the caps bound
 * the polynomial ones. Pure and client-safe (no imports).
 */

export const MAX_REGEX_PATTERN_LENGTH = 500
export const MAX_REGEX_INPUT_LENGTH = 100_000
/** Total exec time one compiled pattern may spend before it refuses to run again. */
export const MAX_REGEX_TIME_BUDGET_MS = 1_000
/**
 * Overlapping alternation may sit under bounded repetition up to this many
 * times in total (`(25[0-5]|2[0-4]\d|1?\d?\d)\.){3}` in an IPv4 pattern is
 * fine: at most 3^3 paths); more, or unbounded, is rejected.
 */
export const MAX_AMBIGUOUS_REPEAT = 10

export class UnsafeRegexError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeRegexError'
  }
}

interface Quantifier {
  /** A quantifier starts here. */
  quantifier: boolean
  /** Can match zero times: `?`, `*`, `{0,…}`. */
  optional: boolean
  /** No upper bound: `*`, `+`, `{n,}`. */
  unbounded: boolean
  /** Can repeat more than once: unbounded, or `{n,m}` / `{n}` with a bound above 1. */
  repeats: boolean
  /** Upper bound on repetitions (1 without a quantifier, Infinity when unbounded). */
  max: number
  length: number
}

function quantifierAt(pattern: string, i: number): Quantifier {
  const ch = pattern[i]
  // A trailing `?` (lazy) belongs to the quantifier.
  const lazy = (n: number) => (pattern[i + n] === '?' ? n + 1 : n)
  if (ch === '*' || ch === '+') return { quantifier: true, optional: ch === '*', unbounded: true, repeats: true, max: Infinity, length: lazy(1) }
  if (ch === '?') return { quantifier: true, optional: true, unbounded: false, repeats: false, max: 1, length: lazy(1) }
  if (ch === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i))
    if (m) {
      const max = m[2] === undefined ? Number(m[1]) : m[3] === '' ? Infinity : Number(m[3])
      return { quantifier: true, optional: Number(m[1]) === 0, unbounded: max === Infinity, repeats: max > 1, max, length: lazy(m[0].length) }
    }
  }
  return { quantifier: false, optional: false, unbounded: false, repeats: false, max: 1, length: 0 }
}

/** Index just past the group that opens at `open` (pattern[open] === '('). */
function groupEnd(pattern: string, open: number): number {
  let depth = 0
  let inClass = false
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') { i++; continue }
    if (inClass) { if (ch === ']') inClass = false; continue }
    if (ch === '[') { inClass = true; continue }
    if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return i + 1
  }
  return pattern.length
}

/** Index just past the character class that opens at `open`. */
function classEnd(pattern: string, open: number): number {
  let i = open + 1
  if (pattern[i] === '^') i++
  if (pattern[i] === ']') i++ // a leading ] is a literal
  for (; i < pattern.length; i++) {
    if (pattern[i] === '\\') { i++; continue }
    if (pattern[i] === ']') return i + 1
  }
  return pattern.length
}

/** Length of the escape at `i` (pattern[i] === '\\'). */
function escapeLength(pattern: string, i: number): number {
  const rest = pattern.slice(i)
  const m = /^\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|[pP]\{[^}]*\}|k<[^>]*>|[1-9]\d*|[\s\S])/.exec(rest)
  return m ? m[0].length : 1
}

/** Where a group's body starts: after `(`, `(?:`, `(?<name>`, or a lookaround's prefix. */
function groupBodyStart(pattern: string, open: number): number {
  if (pattern[open + 1] !== '?') return open + 1
  const m = /^\(\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>|[a-z]*-?[a-z]*:)/.exec(pattern.slice(open))
  return m ? open + m[0].length : open + 2
}

function isLookaround(pattern: string, open: number): boolean {
  return /^\(\?(?:=|!|<=|<!)/.test(pattern.slice(open))
}

/** Top-level alternatives of `body` (split on `|` outside groups and classes). */
function alternatives(body: string): string[] {
  const out: string[] = []
  let depth = 0
  let inClass = false
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\') { i++; continue }
    if (inClass) { if (ch === ']') inClass = false; continue }
    if (ch === '[') { inClass = true; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === '|' && depth === 0) { out.push(body.slice(start, i)); start = i + 1 }
  }
  out.push(body.slice(start))
  return out
}

const ANY_CHAR = '[\\s\\S]'

/**
 * The single-character patterns an alternative can start with, and whether it
 * can match the empty string. Unknown shapes (backreferences) count as any
 * character, so the overlap check errs towards rejecting.
 */
function firstChars(alt: string): { atoms: string[]; nullable: boolean } {
  const atoms: string[] = []
  let i = 0
  while (i < alt.length) {
    const ch = alt[i]
    if (ch === '^' || ch === '$') { i++; continue }
    if (ch === '\\' && (alt[i + 1] === 'b' || alt[i + 1] === 'B')) { i += 2; continue }
    if (ch === '(' && isLookaround(alt, i)) {
      i = groupEnd(alt, i)
      i += quantifierAt(alt, i).length
      continue
    }
    let end: number
    let nullable = false
    if (ch === '\\') {
      end = i + escapeLength(alt, i)
      const esc = alt.slice(i, end)
      atoms.push(/^\\(?:[1-9]|k<)/.test(esc) ? ANY_CHAR : esc)
    } else if (ch === '[') {
      end = classEnd(alt, i)
      atoms.push(alt.slice(i, end))
    } else if (ch === '(') {
      end = groupEnd(alt, i)
      for (const sub of alternatives(alt.slice(groupBodyStart(alt, i), end - 1))) {
        const inner = firstChars(sub)
        atoms.push(...inner.atoms)
        if (inner.nullable) nullable = true
      }
    } else {
      const cp = alt.codePointAt(i) ?? 0
      end = i + (cp > 0xffff ? 2 : 1)
      atoms.push(ch === '.' ? '.' : alt.slice(i, end).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'))
    }
    const q = quantifierAt(alt, end)
    if (!nullable && !q.optional) return { atoms, nullable: false }
    i = end + q.length
  }
  return { atoms, nullable: true }
}

/** Sample characters: ASCII, a few non-ASCII classes, and every literal in the pattern. */
function sampleChars(pattern: string, unicode: boolean): string[] {
  const out = new Set<string>()
  for (let c = 0; c < 128; c++) out.add(String.fromCharCode(c))
  for (const c of [' ', 'é', 'É', 'İ', 'ſ', 'K', ' ', ' ', '中', '﻿']) out.add(c)
  if (unicode) out.add('\u{1F600}')
  for (const c of unicode ? Array.from(pattern) : pattern.split('')) out.add(c)
  return [...out]
}

/** Do two alternatives' first-character sets meet (or can either match empty)? */
function alternativesOverlap(a: { atoms: string[]; nullable: boolean }, b: { atoms: string[]; nullable: boolean }, flags: string, samples: string[]): boolean {
  if (a.nullable || b.nullable) return true
  const compile = (atoms: string[]) => {
    try { return new RegExp(`^(?:${atoms.join('|')})$`, flags) } catch { return null }
  }
  const ra = compile(a.atoms)
  const rb = compile(b.atoms)
  if (!ra || !rb) return true
  return samples.some((c) => ra.test(c) && rb.test(c))
}

/**
 * Returns a reason string when the pattern has a catastrophic-backtracking
 * shape, else null:
 *  - star height above 1: a group whose body repeats without bound, itself
 *    repeated (`)+`, `)*`, `){2,5}`). Bounded inner repetition stays allowed,
 *    so `(\d{3})+` and `(ab?)+` pass;
 *  - overlapping alternation under a repeat: a repeated group containing
 *    (at any depth) an alternation whose branches can start with the same
 *    character or match empty.
 * `flags` matters for the overlap test (`i`, `s`, `u`).
 */
export function findUnsafeRegexShape(pattern: string, flags = ''): string | null {
  /**
   * unbounded: the body repeats without bound. ambiguous: the body holds an
   * alternation whose branches overlap; reps: how many times (product of the
   * repeat bounds) that alternation can already run inside this group.
   */
  interface Group { unbounded: boolean; ambiguous: boolean; reps: number; open: number }
  const stack: Group[] = []
  const overlapFlags = [...new Set(flags.replace(/[^isuv]/g, '').split(''))].join('').replace('v', 'u')
  const unicode = /[uv]/.test(flags)
  let samples: string[] | null = null
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') { i++; continue }
    if (inClass) { if (ch === ']') inClass = false; continue }
    if (ch === '[') { inClass = true; continue }
    if (ch === '(') {
      stack.push({ unbounded: false, ambiguous: false, reps: 1, open: i })
      if (pattern[i + 1] === '?') i++ // (?:  (?=  (?<name> — not a quantifier
      continue
    }
    if (ch === ')') {
      const group = stack.pop() ?? { unbounded: false, ambiguous: false, reps: 1, open: 0 }
      const q = quantifierAt(pattern, i + 1)
      const alts = alternatives(pattern.slice(groupBodyStart(pattern, group.open), i))
      if (alts.length > 1) {
        samples ??= sampleChars(pattern, unicode)
        const firsts = alts.map(firstChars)
        outer: for (let a = 0; a < firsts.length; a++) {
          for (let b = a + 1; b < firsts.length; b++) {
            if (alternativesOverlap(firsts[a], firsts[b], overlapFlags, samples)) { group.ambiguous = true; break outer }
          }
        }
      }
      if (group.unbounded && q.repeats) {
        return `nested quantifier near position ${i + 1} (a repeated group that itself repeats, e.g. (a+)+)`
      }
      const reps = group.reps * q.max
      if (group.ambiguous && reps > MAX_AMBIGUOUS_REPEAT) {
        return `overlapping alternation under a quantifier near position ${i + 1} (alternatives that can match the same text, e.g. (a|ab)*)`
      }
      const parent = stack[stack.length - 1]
      if (parent) {
        // The group, quantified or not, counts as unbounded repetition for its parent.
        if (group.unbounded || q.unbounded) parent.unbounded = true
        if (group.ambiguous) { parent.ambiguous = true; parent.reps = Math.max(parent.reps, reps) }
      }
      if (q.quantifier) i += q.length
      continue
    }
    const q = quantifierAt(pattern, i)
    if (q.quantifier) {
      if (q.unbounded && stack.length) stack[stack.length - 1].unbounded = true
      i += q.length - 1
    }
  }
  return null
}

/** @deprecated Use findUnsafeRegexShape (same check: it now covers overlapping alternation too). */
export const findNestedQuantifier = findUnsafeRegexShape

export interface UserRegexOptions {
  /** Longest subject an exec may run on (default MAX_REGEX_INPUT_LENGTH). */
  maxInputLength?: number
  /** Total exec time before the pattern refuses to run again (default MAX_REGEX_TIME_BUDGET_MS). */
  timeBudgetMs?: number
}

const now = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())

/**
 * A RegExp whose every run checks the subject length and the pattern's
 * remaining time budget. String.prototype.match / matchAll / replace / split
 * and RegExp.prototype.test all go through exec (and split / matchAll build
 * their copy through this constructor), so the caps hold for every use.
 */
class GuardedRegExp extends RegExp {
  private readonly maxInputLength: number
  private readonly timeBudgetMs: number
  private spentMs = 0

  constructor(pattern: string | RegExp, flags?: string, options: UserRegexOptions = {}) {
    super(pattern, flags)
    this.maxInputLength = options.maxInputLength ?? MAX_REGEX_INPUT_LENGTH
    this.timeBudgetMs = options.timeBudgetMs ?? MAX_REGEX_TIME_BUDGET_MS
  }

  override exec(input: string): RegExpExecArray | null {
    const subject = String(input)
    if (subject.length > this.maxInputLength) {
      throw new UnsafeRegexError(`Regex rejected: input is ${subject.length} characters (max ${this.maxInputLength})`)
    }
    if (this.spentMs > this.timeBudgetMs) {
      throw new UnsafeRegexError(`Regex stopped: it used its ${this.timeBudgetMs} ms time budget`)
    }
    const started = now()
    try {
      return super.exec(subject)
    } finally {
      this.spentMs += now() - started
    }
  }
}

/**
 * Compile a user-supplied pattern after the safety checks. Throws
 * UnsafeRegexError (too long / catastrophic shape) or the native SyntaxError
 * for an invalid pattern. The result refuses subjects over the input cap and
 * stops after its time budget (UnsafeRegexError) — see GuardedRegExp.
 */
export function compileUserRegex(pattern: string, flags?: string, options: UserRegexOptions = {}): RegExp {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new UnsafeRegexError(`Regex rejected: pattern is ${pattern.length} characters (max ${MAX_REGEX_PATTERN_LENGTH})`)
  }
  // Native syntax first: the shape check assumes a well-formed pattern.
  const re = new GuardedRegExp(pattern, flags, options)
  const unsafe = findUnsafeRegexShape(pattern, flags ?? '')
  if (unsafe) throw new UnsafeRegexError(`Regex rejected: ${unsafe} can take exponential time`)
  return re
}

/** Throw UnsafeRegexError when the subject string is over the input cap. */
export function assertRegexInput(input: string): string {
  if (input.length > MAX_REGEX_INPUT_LENGTH) {
    throw new UnsafeRegexError(`Regex rejected: input is ${input.length} characters (max ${MAX_REGEX_INPUT_LENGTH})`)
  }
  return input
}

/** `text` as a literal inside a RegExp source (user / author text interpolated into a pattern). */
export function escapeRegExp(text: string): string {
  return String(text).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
}
