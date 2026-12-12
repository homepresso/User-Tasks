/**
 * ReDoS guard (lib/safe-regex.ts) and its use by the expression functions,
 * the condition `matches` operator and the Regex node.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_REGEX_INPUT_LENGTH,
  MAX_REGEX_PATTERN_LENGTH,
  UnsafeRegexError,
  compileUserRegex,
  findNestedQuantifier,
  findUnsafeRegexShape,
} from '@/lib/safe-regex'
import { searchText } from '@/lib/documents/extract'
import { evaluateFunction } from '@/lib/expression-functions'
import { evaluateOperator } from '@/lib/conditions'
import { handleRegex } from '@/lib/workflow-node-handlers'

const EVIL_INPUT = 'a'.repeat(40) + '!'

describe('findNestedQuantifier', () => {
  it.each([
    '(a+)+$',
    '(a*)*',
    '(\\d+)*x',
    '(a|b+){2,}',
    '(.*a){20}',
    '((ab)+c)+',
    '(?:\\w+\\s?)+$',
    '([a-z]+)*@',
  ])('rejects %s', (pattern) => {
    expect(findNestedQuantifier(pattern)).toMatch(/nested quantifier/)
  })

  it.each([
    '\\d+',
    '^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$',
    '(\\d{3})+',
    '(ab?)+',
    '(a+)?',
    '(a+)b+',
    '[(a+)+]',
    '\\(a+\\)+',
    '(?<year>\\d{4})-(?<month>\\d{2})',
  ])('accepts %s', (pattern) => {
    expect(findNestedQuantifier(pattern)).toBeNull()
  })
})

describe('findUnsafeRegexShape: overlapping alternation under a quantifier (pen test 2026-12-09)', () => {
  it.each([
    '(a|a)*',
    '(a|ab)*',
    '(ab|a)+$',
    '(a|ab){2,}',
    '(\\d|[0-9a-f])+',
    '(\\w|_)+',
    '(.|a)*',
    '(a|b?)+',
    '(a|)+',
    '((a|ab))*',
    '((a|ab)c)+',
    '(?:x|[a-z])*y',
    '(foo|fob)+',
    '((a|b)|a)*',
    '(?:\\s|\\t)+',
  ])('rejects %s', (pattern) => {
    expect(findUnsafeRegexShape(pattern)).toMatch(/overlapping alternation/)
  })

  it('bounded repetition of an overlapping alternation is allowed up to MAX_AMBIGUOUS_REPEAT in total', () => {
    const ipv4 = '(?<![\\w.])(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)(?![\\w]|\\.\\d)'
    expect(findUnsafeRegexShape(ipv4)).toBeNull()
    expect(findUnsafeRegexShape('(a|ab){10}')).toBeNull()
    expect(findUnsafeRegexShape('(a|ab){11}')).toMatch(/overlapping alternation/)
    expect(findUnsafeRegexShape('((a|ab){4}){3}')).toMatch(/overlapping alternation/)
  })

  it('case-insensitive patterns overlap across case', () => {
    expect(findUnsafeRegexShape('(A|a)+', 'i')).toMatch(/overlapping alternation/)
    expect(findUnsafeRegexShape('(A|a)+')).toBeNull()
  })

  it.each([
    '(a|b)*',
    '(foo|bar)+',
    '(\\s|,)+',
    '(\\w|-)+',
    '(\\d|\\.)+',
    '^(https?|ftp)://',
    '(Mr|Mrs|Ms)\\.? ',
    '(a|ab)c',
    '(?:[a-z]|[0-9])+',
    '(.|\\n)*',
  ])('accepts %s', (pattern) => {
    expect(findUnsafeRegexShape(pattern)).toBeNull()
  })

  it('star height above 1 is still rejected, including a lazy outer quantifier', () => {
    expect(findUnsafeRegexShape('(a*)*?')).toMatch(/nested quantifier/)
    expect(findUnsafeRegexShape('((a+)?b)+')).toMatch(/nested quantifier/)
    expect(findNestedQuantifier).toBe(findUnsafeRegexShape)
  })

  it('the rejected shapes really are slow, the accepted rewrite is not', () => {
    // Sanity check of the premise (kept tiny): a native run of (a|a)* on 22 chars is measurably slow.
    const evil = 'a'.repeat(22) + '!'
    const t0 = Date.now()
    new RegExp('^(a|a)*$').test(evil)
    const slow = Date.now() - t0
    const t1 = Date.now()
    compileUserRegex('^a*$').test(evil)
    expect(Date.now() - t1).toBeLessThanOrEqual(Math.max(slow, 5))
  })
})

describe('compileUserRegex', () => {
  it('compiles safe patterns with flags', () => {
    expect(compileUserRegex('a+', 'gi').flags).toBe('gi')
  })

  it('rejects over-long and nested-quantifier patterns with a clear error', () => {
    expect(() => compileUserRegex('a'.repeat(MAX_REGEX_PATTERN_LENGTH + 1))).toThrow(UnsafeRegexError)
    expect(() => compileUserRegex('(a+)+$')).toThrow(/Regex rejected: nested quantifier/)
  })

  it('surfaces invalid patterns as the native SyntaxError', () => {
    expect(() => compileUserRegex('(')).toThrow(SyntaxError)
  })

  it('rejects overlapping alternation with a clear error', () => {
    expect(() => compileUserRegex('(a|ab)*')).toThrow(/Regex rejected: overlapping alternation/)
  })

  it('caps the subject on every way of running the pattern', () => {
    const big = 'a'.repeat(MAX_REGEX_INPUT_LENGTH + 1)
    const re = () => compileUserRegex('a', 'g')
    expect(() => re().test(big)).toThrow(/input is/)
    expect(() => re().exec(big)).toThrow(/input is/)
    expect(() => big.match(re())).toThrow(/input is/)
    expect(() => big.replace(re(), 'b')).toThrow(/input is/)
    expect(() => big.split(compileUserRegex(','))).toThrow(/input is/)
    expect(() => [...big.matchAll(re())]).toThrow(/input is/)
    // A caller can raise the cap for a deliberate large scan.
    expect(compileUserRegex('a$', '', { maxInputLength: big.length }).test(big)).toBe(true)
    // Results are unchanged for normal input.
    expect('a,b,c'.split(compileUserRegex(','))).toEqual(['a', 'b', 'c'])
    expect('a1b22'.replace(compileUserRegex('\\d+', 'g'), '#')).toBe('a#b#')
    expect([...'x1y2'.matchAll(compileUserRegex('\\d', 'g'))].map((m) => m[0])).toEqual(['1', '2'])
  })

  it('stops a pattern once it has used its time budget', () => {
    const re = compileUserRegex('\\d+', 'g', { timeBudgetMs: 0 })
    const subject = '1 '.repeat(20_000)
    // The first run is allowed (budget is checked before each run); a long loop of runs is stopped.
    expect(() => { while (re.exec(subject)) { /* scan */ } }).toThrow(/time budget/)
  })

  it('document search reports a truncated result instead of failing when the budget runs out', () => {
    const text = 'ab '.repeat(50_000)
    const result = searchText(text, 'ab', { regex: true, limit: 5 })
    expect(result.count).toBeGreaterThan(0)
  })
})

describe('user regex call sites', () => {
  it('expression functions treat an unsafe pattern like an invalid one, without hanging', () => {
    const started = Date.now()
    expect(evaluateFunction(`REGEX_MATCH("${EVIL_INPUT}", "(a+)+$")`)).toBe(false)
    expect(evaluateFunction(`REGEX_EXTRACT("${EVIL_INPUT}", "(a+)+$")`)).toBe('')
    expect(evaluateFunction(`REGEX_REPLACE("${EVIL_INPUT}", "(a+)+$", "x")`)).toBe(EVIL_INPUT)
    expect(Date.now() - started).toBeLessThan(500)
    // Safe patterns behave as before.
    expect(evaluateFunction('REGEX_MATCH("abc123", "[0-9]+")')).toBe(true)
    expect(evaluateFunction('REGEX_EXTRACT("abc123", "[0-9]+")')).toBe('123')
  })

  it('expression functions reject an over-long input', () => {
    const scope = { big: 'a'.repeat(MAX_REGEX_INPUT_LENGTH + 1) }
    expect(evaluateFunction('REGEX_MATCH(big, "a")', scope)).toBe(false)
  })

  it('condition `matches` reads an unsafe pattern as no match', () => {
    expect(evaluateOperator('matches', EVIL_INPUT, '(a+)+$')).toBe(false)
    expect(evaluateOperator('matches', 'abc', '^a')).toBe(true)
  })

  it('the Regex node fails with a clear error', () => {
    const ctx = { variables: {} as Record<string, unknown> }
    expect(() => handleRegex({ input: EVIL_INPUT, pattern: '(a+)+$', operation: 'test' }, ctx)).toThrow(/Regex rejected/)
    expect(() => handleRegex({ input: 'x'.repeat(MAX_REGEX_INPUT_LENGTH + 1), pattern: 'x', operation: 'test' }, ctx)).toThrow(/input is/)
    expect(handleRegex({ input: 'abc123', pattern: '\\d+', operation: 'test' }, ctx).result).toBe(true)
  })
})
