import { describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async () => read.value) }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { referenceDetails } from '@/lib/services/app-reference-widgets'
import { toCard } from '@/lib/services/app-card-sources'
import { computeColumns } from '@/lib/services/app-reference-lookups'

const record = { title: 'Wheel throwing', enrolledStudents: 3, maxStudents: 10, email: 'h@example.com', secret: 'no' }

describe('computed fields on card_view and record_details', () => {
  it('schema', () => {
    const computed = [{ column: 'students', expression: '{{=CONCAT(enrolledStudents, " of ", maxStudents)}}' }]
    expect(WIDGET_CONFIG_SCHEMAS.card_view.parse({ computed }).computed).toEqual(computed)
    expect(WIDGET_CONFIG_SCHEMAS.record_details.parse({ computed }).computed).toEqual(computed)
  })
  it('a card field reads a computed column', () => {
    const [r] = computeColumns([record], [{ column: 'students', expression: '{{=CONCAT(enrolledStudents, " of ", maxStudents)}}' }])
    const card = toCard(r, '1', { template: { title: 'title', image_style: 'none', badge_colors: [], fields: [{ key: 'students' }] }, actions: [], click_key: null } as never)
    expect(card.fields[0].value).toBe('3 of 10')
  })
  it('record details: computed fields, and only the fields a format reads travel with it', async () => {
    read.value = { records: [record], single: record, truncated: false, name: 'Class', cached: false, next_cursor: null }
    const out = await referenceDetails({} as never, {
      reference_id: 'r', computed: [{ column: 'students', expression: '{{=CONCAT(enrolledStudents, " of ", maxStudents)}}' }],
      sections: [{ fields: [{ key: 'students' }, { key: 'title', secondary: 'email' }] }],
    } as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never) as { sections: Array<{ fields: Array<{ key: string; value: unknown; reads?: Record<string, unknown> }> }> }
    expect(out.sections[0].fields[0].value).toBe('3 of 10')
    expect(out.sections[0].fields[1].reads).toEqual({ email: 'h@example.com' })
    expect(JSON.stringify(out)).not.toContain('"no"')
  })
})
