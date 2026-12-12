/** File prompt fields: kept files count toward max_files before uploading (five kept of five → no sixth upload). */
import { describe, expect, it } from 'vitest'
import { promptFileRoom } from '@/components/apps/prompt-dialog'
import { readFileSync } from 'node:fs'

describe('kept files count toward max_files', () => {
  it('room left', () => {
    expect(promptFileRoom(5, 5)).toBe(0)
    expect(promptFileRoom(5, 3)).toBe(2)
    expect(promptFileRoom(5, 7)).toBe(0)
    expect(promptFileRoom(undefined, 3)).toBeNull()
  })
  it('the upload box takes only the room left; full shows how to make room', () => {
    const src = readFileSync('components/apps/prompt-dialog.tsx', 'utf8')
    expect(src).toMatch(/max_files: Math\.max\(1, room\)/)
    expect(src).toMatch(/remove one to add another/)
    expect(src).toMatch(/next\.slice\(0, Math\.max\(0, room\)\)/)
  })
})
