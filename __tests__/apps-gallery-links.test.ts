import { describe, expect, it } from 'vitest'
import { linkItems } from '@/lib/apps/link-items'
import { columnFormatSchema } from '@/lib/apps/schema'

describe('gallery / links formats', () => {
  it('reads URL lists and file objects; only https / same-site links; images detected', () => {
    const items = linkItems([
      'https://firebasestorage.googleapis.com/v0/b/p/o/photos%2Fa.jpg?alt=media',
      { downloadUrl: 'https://files.example.com/id-card.pdf', fileName: 'ID card.pdf' },
      { url: 'https://cdn.example.com/x', name: 'Cover', contentType: 'image/png' },
      'javascript:alert(1)', 'http://insecure.example.com/a.png', '/files/local.png',
      'https://files.example.com/id-card.pdf',
    ])
    expect(items.map((i) => [i.name, i.image])).toEqual([['a.jpg', true], ['ID card.pdf', false], ['Cover', true], ['local.png', true]])
  })
  it('empty values and formats', () => {
    expect(linkItems(null)).toEqual([])
    expect(linkItems('https://a.example.com/one.png')).toHaveLength(1)
    expect(columnFormatSchema.parse({ format: 'gallery' }).format).toBe('gallery')
    expect(columnFormatSchema.parse({ format: 'links' }).format).toBe('links')
  })
})
