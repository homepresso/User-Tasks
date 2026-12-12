import { describe, expect, it } from 'vitest'
import { reads } from '@/lib/services/ui-reads/apps'
import { columnFormatSchema } from '@/lib/apps/schema'

describe('qr field format', () => {
  it('is a format and the server draws the SVG', async () => {
    expect(columnFormatSchema.parse({ format: 'qr' }).format).toBe('qr')
    const read = (reads as any)['apps.qr']
    const out = await read.run({} as never, { text: 'https://pay.example.com/walk-in/abc123' })
    expect(out.svg).toMatch(/^<svg[\s\S]*<\/svg>\s*$/)
    expect(read.args.safeParse({ text: 'x'.repeat(1001) }).success).toBe(false)
  })
})
