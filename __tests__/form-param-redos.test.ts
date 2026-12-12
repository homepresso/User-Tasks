import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compilePattern, formParamConstraintError, normalizeFormParams } from '@/lib/forms/form-params'
import { escapeRegExp } from '@/lib/safe-regex'

/**
 * Pen test 2026-12-09 INJ-2: form-author patterns ran on the server through a
 * bare `new RegExp`, so `(a+)+b` against a 32-character query parameter
 * blocked the event loop for ~45 s. Patterns now go through the ReDoS guard
 * (lib/safe-regex.ts compileUserRegex) when saved AND when run.
 */
describe('form parameter patterns (ReDoS guard)', () => {
  it('drops a catastrophic pattern when the form is saved', () => {
    const [param] = normalizeFormParams([{ name: 'code', type: 'text', pattern: '(a+)+b' }])
    expect(param.pattern).toBeUndefined()
    expect(compilePattern('(a+)+b')).toBeNull()
    expect(compilePattern('[A-Z]{3}-\\d+')).toBeInstanceOf(RegExp)
  })

  it('never runs a catastrophic pattern stored before the guard', () => {
    const started = Date.now()
    expect(formParamConstraintError({ type: 'text', pattern: '(a+)+b' }, 'a'.repeat(40))).toBeNull()
    expect(Date.now() - started).toBeLessThan(200)
  })

  it('still checks ordinary patterns, and caps the tested length', () => {
    expect(formParamConstraintError({ type: 'text', pattern: '[A-Z]{3}' }, 'ABC')).toBeNull()
    expect(formParamConstraintError({ type: 'text', pattern: '[A-Z]{3}' }, 'abc')).toMatch(/expected format/)
    expect(formParamConstraintError({ type: 'text', pattern: 'a*' }, 'a'.repeat(5000))).toMatch(/expected format/)
  })

  it('escapeRegExp makes author text literal', () => {
    expect(new RegExp(`^${escapeRegExp('a.b(c)*')}$`).test('a.b(c)*')).toBe(true)
    expect(new RegExp(`^${escapeRegExp('a.b')}$`).test('axb')).toBe(false)
  })
})

describe('no bare RegExp from an author pattern', () => {
  it('every `.pattern` / `.regex` compiled on the server goes through compileUserRegex', () => {
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) { walk(path); continue }
        if (!/\.tsx?$/.test(name) || name === 'safe-regex.ts') continue
        readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
          if (/new RegExp\([^)]*\.(pattern|regex)\b/.test(line)) offenders.push(`${path}:${i + 1}`)
        })
      }
    }
    walk(join(process.cwd(), 'lib'))
    walk(join(process.cwd(), 'app'))
    expect(offenders).toEqual([])
  })
})
