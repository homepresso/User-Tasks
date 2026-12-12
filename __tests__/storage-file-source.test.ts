import { describe, expect, it } from 'vitest'
import { fileSource } from '@/lib/storage/files'

const ID = '3f2b6c1e-9a4d-4b7e-8c21-5d6e7f8a9b0c'

describe('fileSource: uploaded file records', () => {
  it('maps an uploaded file object to its attachment link (read tenant-scoped by fetchFile)', () => {
    expect(fileSource({ id: ID, name: 'photo.jpg', mime_type: 'image/jpeg', size: 10 })).toBe(`/attachments/${ID}`)
  })
  it('accepts the same object as JSON text (as a reference input carries it)', () => {
    expect(fileSource(JSON.stringify({ id: ID, name: 'photo.jpg', mime_type: 'image/jpeg', size: 10 }))).toBe(`/attachments/${ID}`)
    expect(fileSource(JSON.stringify([{ id: ID, name: 'a.png' }]))).toBe(`/attachments/${ID}`)
  })
  it('keeps existing behaviour for urls, refs and plain strings', () => {
    expect(fileSource({ url: 'https://x.test/a.png', id: ID, name: 'a' })).toBe('https://x.test/a.png')
    expect(fileSource('storage://task-files/a/b.png')).toBe('storage://task-files/a/b.png')
    expect(fileSource('not json {')).toBe('not json {')
    expect(fileSource({ id: 'not-a-uuid', name: 'x' })).toBe('[object Object]')
  })
})
