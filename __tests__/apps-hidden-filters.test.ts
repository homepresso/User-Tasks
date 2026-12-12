import { describe, expect, it, vi } from 'vitest'
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { pageFilterSchema } from '@/lib/apps/schema'
import { FilterBar } from '@/components/apps/inputs'

describe('hidden page filters', () => {
  const ticket = pageFilterSchema.parse({ id: 'ticket', kind: 'text', label: 'Ticket id', hidden: true })
  const status = pageFilterSchema.parse({ id: 'status', kind: 'text', label: 'Status', options: ['open', 'closed'] })
  const render = (filters: unknown[]) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(FilterBar, { filters: filters as never, values: { ticket: 'T-1' } as never, onChange: () => {}, app: 'a' })))
  it('validates and is left out of the filter bar', () => {
    expect(ticket.hidden).toBe(true)
    const html = render([ticket, status])
    expect(html).not.toContain('Ticket id')
    expect(html).toContain('Status')
  })
  it('a page with only hidden filters shows no filter bar', () => {
    expect(render([ticket])).toBe('')
  })
})
