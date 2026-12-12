import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/server-read', () => ({ serverQuery: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

import { pageFilterSchema, WIDGET_CONFIG_SCHEMAS, referenceBindingSchema } from '@/lib/apps/schema'
import { findReferenceField } from '@/lib/services/app-prompt-options'
import { resolveReferenceInputs } from '@/lib/apps/reference-source'

const REF = '0f000000-0000-4000-8000-0000000000c1'
const optionsReference = { reference_id: REF, reference_inputs: { q: '{{page.q}}' }, results_path: 'rows', value_field: 'id', label_field: 'name' }

describe('reference pickers on filters and input widgets', () => {
  it('schema: filter options_reference + multiple, input kind reference, json_list binding', () => {
    expect(pageFilterSchema.parse({ id: 'people', kind: 'text', label: 'People', options_reference: optionsReference, multiple: true }).options_reference?.reference_id).toBe(REF)
    expect(WIDGET_CONFIG_SCHEMAS.input.parse({ variable: 'who', kind: 'reference', options_reference: optionsReference, multiple: true, max_length: 10 }).kind).toBe('reference')
    expect(referenceBindingSchema.parse({ filter: 'people', as: 'json_list' }).as).toBe('json_list')
  })
  it('the server finds the saved filter (by id) or input widget (by variable) — never a picker it was not given', () => {
    const filters = [{ id: 'people', kind: 'text', label: 'People', options_reference: optionsReference }]
    const layout = { widgets: [{ id: 'w1', type: 'input', config: { variable: 'who', kind: 'reference', options_reference: optionsReference } }] }
    expect(findReferenceField(filters, 'people', REF)).toBeTruthy()
    expect(findReferenceField(layout, 'who', REF)).toBeTruthy()
    expect(findReferenceField(filters, 'people', '0f000000-0000-4000-8000-0000000000c2')).toBeNull()
    expect(findReferenceField(filters, 'other', REF)).toBeNull()
  })
  it('json_list sends the picked values as a JSON list', () => {
    const out = resolveReferenceInputs({ ids: { filter: 'people', as: 'json_list' } } as never, ['ids'], { userId: null, email: null, filters: { people: 'a, b,c' } } as never)
    expect(JSON.parse(out.ids)).toEqual(['a', 'b', 'c'])
  })
  it('input widget counter', { timeout: 60_000 }, async () => {
    const { InputWidget } = await import('@/components/apps/widgets/input-widget')
    const runtime = await import('@/components/apps/runtime')
    vi.spyOn(runtime, 'useAppRuntime').mockReturnValue({ scope: { var: { note: 'x'.repeat(9) } }, setVariable: () => null } as never)
    const html = renderToStaticMarkup(createElement(InputWidget, { widget: { id: 'w', type: 'input', config: WIDGET_CONFIG_SCHEMAS.input.parse({ variable: 'note', kind: 'text', max_length: 10 }) } as never, context: { app: 'a', page: 'p', filters: {} } as never }))
    expect(html).toContain('data-input-counter')
    expect(html).toContain('9 / 10')
  })
})
