/**
 * Objects as references in their own right (R2, P1): the internal
 * `__objects__` integration is hidden from lists, object references read as
 * "Object" in every picker and are listed by their own name, generated
 * references follow their object, and report sources say "Objects: <name>".
 * Stored names are unchanged.
 */
import { describe, expect, it } from 'vitest'
import { displayReferenceName, isGeneratedObjectReference, isObjectsIntegration, orderObjectReferences, referenceSourceLabel } from '@/lib/objects/model'
import { referencePickerHint, referencePickerOption } from '@/lib/custom-references/types'
import { referenceToSource } from '@/lib/report-sources'
import { pickerHint } from '@/lib/services/app-search'

const objRef = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, integration: { name: '__objects__' },
  request_config: { _executor: 'object', method: 'GET', operation: 'query', object_id: id.split(':')[0], ...extra },
})

describe('object presentation', () => {
  it('recognises the internal integration by name or executor', () => {
    expect(isObjectsIntegration({ name: '__objects__' })).toBe(true)
    expect(isObjectsIntegration({ name: 'Other', config: { _executor: 'object' } })).toBe(true)
    expect(isObjectsIntegration({ name: 'Stripe', config: { base_url: 'https://api.stripe.com' } })).toBe(false)
    expect(isObjectsIntegration(null)).toBe(false)
  })

  it('labels and names', () => {
    const own = objRef('o1', 'Object: Customers')
    expect(referenceSourceLabel(own)).toBe('Object')
    expect(displayReferenceName(own)).toBe('Customers')
    expect(referenceSourceLabel({ integration: { name: 'Stripe' }, request_config: { method: 'GET' } })).toBe('Stripe')
    expect(displayReferenceName({ name: 'Object: not an object', request_config: {} })).toBe('Object: not an object')
  })

  it('pickers: "Object" instead of the internal integration', () => {
    const own = objRef('o1', 'Object: Customers')
    expect(referencePickerHint(own)).toBe('Object')
    expect(referencePickerOption(own)).toEqual({ value: 'o1', label: 'Customers', hint: 'Object' })
    expect(referencePickerHint({ integration: { name: 'Stripe' }, request_config: {} })).toBe('Stripe')
    expect(pickerHint('reference', { integration: { name: '__objects__' } })).toBe('Object')
  })

  it('generated references follow their object', () => {
    const a = objRef('a', 'Object: Accounts')
    const b = objRef('b', 'Object: Bills')
    const bList = objRef('b:list', 'Bills: List All', { object_id: 'b', operation: 'list', table_id: 't1' })
    const orphan = objRef('z:x', 'Gone: Delete', { object_id: 'z', operation: 'delete', table_id: 't2' })
    expect(isGeneratedObjectReference(bList)).toBe(true)
    expect(isGeneratedObjectReference(b)).toBe(false)
    expect(orderObjectReferences([orphan, bList, b, a]).map((r) => r.name)).toEqual(['Object: Accounts', 'Object: Bills', 'Bills: List All', 'Gone: Delete'])
  })

  it('report sources read "Objects: <name>"', () => {
    expect(referenceToSource({ ...objRef('o1', 'Object: Customers'), outputs: [] }).label).toBe('Objects: Customers')
    expect(referenceToSource({ id: 'r', name: 'Invoices', integration: { name: 'Stripe' }, outputs: [] }).label).toBe('Stripe: Invoices')
  })
})
