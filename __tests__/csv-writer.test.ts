import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { csvCell, guardCsvText, objectsToCsv, toCsvText, unguardCsvText } from '@/lib/csv-writer'

/**
 * The one guarded CSV writer (pen test 2026-12-09 IMP-7): the workflow CSV
 * write step built its own lines without the formula guard. Every CSV / TSV
 * builder goes through lib/csv-writer.ts; the scan below rejects new
 * hand-rolled ones (a `"…"` quote-doubling escape outside the writer).
 */
describe('csv writer', () => {
  it('guards text cells that a spreadsheet would evaluate, not numbers', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`)
    for (const s of ['+1', '-cmd', '@SUM(A1)', '\tx', '\rx']) expect(csvCell(s).replace(/^"|"$/g, '').startsWith("'")).toBe(true)
    expect(csvCell(-5)).toBe('-5')
    expect(csvCell(true)).toBe('true')
    expect(csvCell(null)).toBe('')
    expect(csvCell({ a: '=1' })).toBe('"{""a"":""=1""}"')
    expect(csvCell('=1', { guard: false })).toBe('=1')
    expect(unguardCsvText(guardCsvText('=1'))).toBe('=1')
  })

  it('quotes delimiters, quotes, line breaks and edge whitespace', () => {
    expect(toCsvText([['a,b', 'say "hi"', 'x\ny', ' pad', 'ok']])).toBe('"a,b","say ""hi""","x\ny"," pad",ok')
    expect(toCsvText([['a\tb', 'c']], { delimiter: '\t', lineEnd: '\n' })).toBe('"a\tb"\tc')
    expect(toCsvText([['h'], ['v']], { bom: true, trailingNewline: true })).toBe('\ufeffh\r\nv\r\n')
    expect(objectsToCsv([{ a: 1, b: '=x' }, { a: 2 }], undefined, { lineEnd: '\n' })).toBe("a,b\n1,'=x\n2,")
  })

  it('the workflow CSV write step uses the guarded writer', () => {
    const engine = readFileSync(join(process.cwd(), 'lib/workflow-engine.ts'), 'utf8')
    const write = engine.slice(engine.indexOf('Write mode: convert JSON array to CSV file'), engine.indexOf('storeWorkflowFile(supabase, tenantId, buffer, "csv"'))
    expect(write).toContain('objectsToCsv(')
  })
})

describe('no hand-rolled CSV builders', () => {
  /** Quote-doubling that is not CSV (SQL identifiers, expression literals, display text). */
  const ALLOWED = new Set(['lib/admin/ops/migrations.ts'])
  const QUOTE_DOUBLING = /replace(?:All)?\(\s*(?:\/"\/g|'"'|"\\"")\s*,\s*(?:'""'|"\\"\\""|`""`)\s*\)/

  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      if (name === 'node_modules' || name.startsWith('.')) return []
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return files(path)
      return /\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') ? [path] : []
    })
  }

  it('every quote-doubling escape lives in lib/csv-writer.ts', () => {
    const root = process.cwd()
    const offenders = ['lib', 'app', 'components'].flatMap((d) => files(join(root, d)))
      .map((f) => relative(root, f))
      .filter((f) => f !== 'lib/csv-writer.ts' && !ALLOWED.has(f) && !f.startsWith('lib/docs/content/'))
      .filter((f) => QUOTE_DOUBLING.test(readFileSync(join(root, f), 'utf8')))
    expect(offenders, 'build CSV with lib/csv-writer.ts (toCsvText / objectsToCsv / csvCell)').toEqual([])
  })
})
