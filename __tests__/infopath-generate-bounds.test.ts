import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeInfoPath } from '@/lib/infopath/analyze'
import { generateForms } from '@/lib/infopath/generate'
import { FieldKeyAllocator, RESERVED_FIELD_KEYS, uniqueFieldKey } from '@/lib/task-field-schema'
import { writeCab } from './helpers/cab-writer'
import { fixtureXsn } from './helpers/infopath-fixtures'

/**
 * InfoPath conversion bounds (pen test 2026-12-09 IMP-3): key allocation is
 * linear (persistent taken-set, per-root counters), the controls over the
 * converted views are capped, and the conversion has a deadline.
 */
const dir = join(process.cwd(), '__tests__/fixtures/infopath/expense-report')
const rd = (f: string) => readFileSync(join(dir, f), 'utf8')

/** The expense report with its table body repeated `rep` times (many controls with the same names). */
function amplified(rep: number): Uint8Array {
  let xsl = rd('view1.xsl')
  const a = xsl.indexOf('<tbody vAlign="top">') + 20
  const b = xsl.indexOf('</tbody>')
  xsl = xsl.slice(0, a) + xsl.slice(a, b).repeat(rep) + xsl.slice(b)
  return new Uint8Array(writeCab([{ name: 'manifest.xsf', data: rd('manifest.xsf') }, { name: 'myschema.xsd', data: rd('myschema.xsd') }, { name: 'template.xml', data: rd('template.xml') }, { name: 'view1.xsl', data: xsl }]))
}

describe('FieldKeyAllocator', () => {
  it('gives the names uniqueFieldKey gives', () => {
    const alloc = new FieldKeyAllocator(RESERVED_FIELD_KEYS)
    const plain = new Set<string>(RESERVED_FIELD_KEYS)
    for (const base of ['Amount', 'Amount', 'amount', 'Amount 2', 'Amount', 'status', '1st', '', 'Amount']) {
      const expected = uniqueFieldKey(base, plain)
      plain.add(expected)
      expect(alloc.allocate(base)).toBe(expected)
    }
  })

  it('allocates many keys with the same root in linear time', () => {
    const alloc = new FieldKeyAllocator()
    const started = Date.now()
    for (let i = 0; i < 50_000; i++) alloc.allocate('field')
    expect(Date.now() - started).toBeLessThan(2000)
    expect(alloc.taken.size).toBe(50_000)
    expect(alloc.allocate('field', { raw: true, suffixed: true })).toBe('field_50001')
  })
})

describe('generateForms bounds', () => {
  it('converts an amplified form quickly', () => {
    const model = analyzeInfoPath(amplified(1500), { budgetMs: 30_000 })
    const started = Date.now()
    const { forms } = generateForms(model, { mode: 'per_view' })
    expect(Date.now() - started).toBeLessThan(1500)
    const keys = forms[0].input.fields.map((f) => f.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('refuses more controls than the cap', () => {
    const model = analyzeInfoPath(amplified(200), { budgetMs: 30_000 })
    expect(() => generateForms(model, { maxControls: 100 })).toThrow(/too many controls/)
  })

  it('stops at the deadline', () => {
    const model = analyzeInfoPath(fixtureXsn('expense-report'))
    expect(() => generateForms(model, { budgetMs: -1 })).toThrow(/took too long/)
    expect(generateForms(model).forms.length).toBeGreaterThan(0)
  })
})
