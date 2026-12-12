import { describe, expect, it } from 'vitest'
import { writeZip } from '@/lib/packages/zip'
import { packPackage, sha256Hex, unpackPackage } from '@/lib/packages/format'
import { fromPackageFiles, PACKAGE_MAX_TOTAL_ROWS_FACTOR } from '@/lib/packages/build'
import { maxRowsPerTable } from '@/lib/portability/table-rows'

/**
 * .utpkg post-unzip amplification (pen test 2026-12-09 IMP-2): the files index
 * and the archive entries match one to one, every body is materialised once,
 * a rows file serves one table, and rows are capped.
 */
const header = (extra: Record<string, unknown> = {}) => ({ format_version: 1, kind: 'usertasks.package', package: { slug: 'a' }, data: {}, requirements: [], dependencies: [], checksum: 'x', ...extra })
const zipOf = (manifest: unknown, entries: Array<{ path: string; data: Buffer }>) => writeZip([{ path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }, ...entries])

describe('package index amplification', () => {
  it('refuses an index that lists the same file twice (PoC imp-utpkg-dup-index)', () => {
    const big = Buffer.alloc(1024 * 1024, 0x61)
    const files = Array.from({ length: 40 }, () => ({ path: 'README.md', sha256: 'x', size: 1 }))
    expect(() => unpackPackage(zipOf(header({ files }), [{ path: 'README.md', data: big }]))).toThrow(/more than once/)
  })

  it('refuses duplicate archive entry names and index entries without a body', () => {
    const a = Buffer.from('a')
    expect(() => unpackPackage(zipOf(header({ files: [{ path: 'x', sha256: sha256Hex(a), size: 1 }] }), [{ path: 'x', data: a }, { path: 'x', data: a }]))).toThrow(/duplicate file names/)
    expect(() => unpackPackage(zipOf(header({ files: [{ path: 'x', sha256: 'x', size: 1 }, { path: 'y', sha256: 'y', size: 1 }] }), []))).toThrow(/more files than/)
    expect(() => unpackPackage(zipOf(header({ files: [{ path: 'manifest.json', sha256: 'x', size: 1 }] }), [{ path: 'x', data: a }]))).toThrow(/invalid files index/)
  })

  it('still reads a normal package', () => {
    const built = packPackage({ header: header() as any, files: [{ path: 'README.md', content: 'hi' }, { path: 'data/t.ndjson', content: '{"id":"1","data":{"a":1}}\n' }] })
    const u = unpackPackage(built.bytes)
    expect(u.verification.valid).toBe(true)
    expect(u.files.map((f) => f.path).sort()).toEqual(['README.md', 'data/t.ndjson'].sort())
  })
})

describe('package rows amplification', () => {
  const read = (data: Record<string, unknown>, files: Array<{ path: string; content: string }>) => fromPackageFiles({ ...header(), data } as any, files)

  it('a rows file serves one table only', () => {
    const { contents, errors } = read({ t1: { mode: 'rows', rows_file: 'data/t.ndjson' }, t2: { mode: 'rows', rows_file: 'data/t.ndjson' } }, [{ path: 'data/t.ndjson', content: '{"id":"1"}\n' }])
    expect(contents.data.t1).toEqual({ mode: 'rows', rows: [{ id: '1', data: {} }] })
    expect(contents.data.t2).toEqual({ mode: 'schema' })
    expect(errors.join()).toMatch(/more than one table/)
  })

  it('caps rows per table and per package (PoC imp-utpkg-ndjson-rows)', () => {
    const per = maxRowsPerTable()
    const content = '{}\n'.repeat(per + 50)
    const { contents, errors } = read({ t: { mode: 'rows', rows_file: 'a.ndjson' } }, [{ path: 'a.ndjson', content }])
    expect(contents.data.t.rows).toHaveLength(per)
    expect(errors.join()).toMatch(/too many rows/)

    const tables = PACKAGE_MAX_TOTAL_ROWS_FACTOR + 2
    const data = Object.fromEntries(Array.from({ length: tables }, (_, i) => [`t${i}`, { mode: 'rows', rows_file: `f${i}` }]))
    const files = Array.from({ length: tables }, (_, i) => ({ path: `f${i}`, content: '{}\n'.repeat(per) }))
    const many = read(data, files)
    const total = Object.values(many.contents.data).reduce((n, t) => n + (t.rows?.length ?? 0), 0)
    expect(total).toBe(per * PACKAGE_MAX_TOTAL_ROWS_FACTOR)
  })
})
