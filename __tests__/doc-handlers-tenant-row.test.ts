/**
 * Word / Excel / PowerPoint "template from a data table row": the engine's
 * client is service-role and the row was read by id alone, so a workflow
 * author could name a row of another workspace and have its file cell used
 * as their template (its content then lands in their generated document).
 */
import { describe, expect, it, vi } from 'vitest'

const fetchFile = vi.hoisted(() => vi.fn(async () => { throw new Error('fetched') }))
vi.mock('@/lib/storage/files', async (orig) => ({ ...(await orig() as object), fetchFile }))

import { handleDocWord, handleDocExcel, handleDocPowerpoint } from '@/lib/doc-handlers'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const A = '0e5f0000-0000-4000-8000-00000000000a'
const B = '0e5f0000-0000-4000-8000-00000000000b'
const TABLE_A = '0e5f0000-0000-4000-8000-0000000000a3'
const TABLE_B = '0e5f0000-0000-4000-8000-0000000000b3'
const ROW_A = '0e5f0000-0000-4000-8000-0000000000a4'
const ROW_B = '0e5f0000-0000-4000-8000-0000000000b4'

const db = () => createFakeSupabase({
  custom_table_rows: [
    { id: ROW_A, tenant_id: A, table_id: TABLE_A, data: { tpl: { url: 'https://files.example.com/a.docx', path: 'a' } } },
    { id: ROW_B, tenant_id: B, table_id: TABLE_B, data: { tpl: { url: 'https://files.example.com/b-contract.docx', path: 'b' } } },
  ],
} as any).client as any

const run = (handler: any, table: string, row: string) => handler(
  { source_mode: 'table', table_id: table, table_row_id: row, table_file_column: 'tpl', output_variable: 'out' },
  (v: any) => v, db(), A, () => undefined, () => undefined,
)

describe('doc template from a data table row stays in the run\'s tenant', () => {
  it.each([['word', handleDocWord], ['excel', handleDocExcel], ['powerpoint', handleDocPowerpoint]])('%s: another workspace\'s row is never fetched', async (_name, handler) => {
    fetchFile.mockClear()
    await run(handler, TABLE_A, ROW_B).catch(() => undefined)
    await run(handler, TABLE_B, ROW_B).catch(() => undefined)
    expect(fetchFile).not.toHaveBeenCalled()
  })

  it('own row is used', async () => {
    fetchFile.mockClear()
    await run(handleDocWord, TABLE_A, ROW_A).catch(() => undefined)
    expect(fetchFile).toHaveBeenCalledTimes(1)
    expect(String((fetchFile.mock.calls as unknown as unknown[][])[0][0])).toBe('https://files.example.com/a.docx')
  })
})
