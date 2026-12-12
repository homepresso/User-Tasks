import { describe, expect, it } from 'vitest'
import { formatColumnValue, formatCardField } from '@/lib/apps/field-format'
import { columnFormatSchema, WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { scaleMinorUnits } from '@/lib/services/app-widgets'

describe('minor units (cents)', () => {
  it('currency and number formats divide by 100', () => {
    expect(formatColumnValue('balanceCents', 1999, columnFormatSchema.parse({ format: 'currency', currency: 'USD', minor_units: true }))!.value).toBe('$19.99')
    expect(formatCardField({ key: 'x', format: 'number', minor_units: true }, 250000).value).toMatch(/^2,500$/)
    expect(formatColumnValue('n', 1999, columnFormatSchema.parse({ format: 'currency', currency: 'USD' }))!.value).toBe('$1,999.00')
  })
  it('metric / goal values scale on the server; a goal percentage is recomputed against a target in dollars', () => {
    const metric = WIDGET_CONFIG_SCHEMAS.metric.parse({ source: 'reference', format: 'currency', minor_units: true })
    expect((scaleMinorUnits({ type: 'metric', value: 12345, previous: 10000 }, metric) as any)).toMatchObject({ value: 123.45, previous: 100 })
    expect((scaleMinorUnits({ type: 'goal', value: 50000, target: 1000, pct: 5000 }, { minor_units: true, target: 1000 }) as any).pct).toBe(50)
    expect(scaleMinorUnits({ type: 'metric', value: 5 }, { minor_units: false })).toEqual({ type: 'metric', value: 5 })
  })
})
