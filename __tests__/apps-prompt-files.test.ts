import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/server-read', () => ({ serverQuery: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

import { promptFieldSchema } from '@/lib/apps/schema'
import { validateWorkflowInputs } from '@/lib/workflow-inputs'

describe('prompt file fields', () => {
  it('schema', () => {
    expect(promptFieldSchema.parse({ name: 'photos', label: 'Photos', kind: 'file', files: { max_files: 5, types: ['images'], camera: true } }).kind).toBe('file')
    expect(promptFieldSchema.safeParse({ name: 'p', label: 'P', kind: 'file', files: { types: ['exe'] } }).success).toBe(false)
  })
  it('existing files: https only, JSON or comma list', async () => {
    const { promptExistingFiles } = await import('@/components/apps/prompt-dialog')
    expect(promptExistingFiles('["https://a.example/x.png","http://b/y.png",{"url":"https://c.example/z.jpg"}]')).toEqual(['https://a.example/x.png', 'https://c.example/z.jpg'])
    expect(promptExistingFiles('https://a.example/1.png, javascript:alert(1)')).toEqual(['https://a.example/1.png'])
    expect(promptExistingFiles(null)).toEqual([])
  })
  it('the comma-joined ids the prompt sends are a valid attachments start input (the server then checks the uploads)', () => {
    const id1 = '0f000000-0000-4000-8000-000000000001', id2 = '0f000000-0000-4000-8000-000000000002'
    const out = validateWorkflowInputs([{ key: 'photos', label: 'Photos', type: 'attachments', required: false }] as never, { photos: `${id1},${id2}` })
    expect(out.ok).toBe(true)
    if (out.ok) expect((out.values.photos as Array<{ id: string }>).map((f) => f.id)).toEqual([id1, id2])
  })
  it('without a workflow start the field explains itself; with one it renders the upload control', async () => {
    const { FieldInput } = await import('@/components/apps/prompt-dialog')
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
    const html = (source: unknown) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(FieldInput, { id: 'x', field: { name: 'photos', label: 'Photos', kind: 'file', default: 'https://a.example/x.png' } as never, value: '', set: () => {}, source: source as never })))
    expect(html({ app: 'a', page: 'p' })).toContain('Attachments input named')
    const withStart = html({ app: 'a', page: 'p', workflowId: '0f000000-0000-4000-8000-0000000000aa' })
    expect(withStart).toContain('data-prompt-files')
    expect(withStart).toContain('src="https://a.example/x.png"')
  })
})
