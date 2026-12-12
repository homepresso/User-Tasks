/**
 * App-only components (manifest targets without "form") on forms: refused
 * on save on every path (they all go through formReferenceProblems — designer
 * action, REST, MCP, config-as-code / package import, drafts), and an
 * existing form that already uses one gets the frame route's "not
 * available" document instead of the component.
 */
import { describe, expect, it } from 'vitest'
import { fakeDb } from './helpers/integrity-fake-db'
import { compatibleVersion, formTargetErrors } from '@/lib/forms/custom-controls/manifest'
import { frameUrl } from '@/lib/forms/custom-controls/frame'
import { formReferenceProblems, customControlTargetProblems } from '@/lib/services/form-integrity'
import { assertFrameTarget } from '@/lib/services/form-control-frame'
import { pickCompatibleVersion } from '@/lib/services/form-controls'
import { parseFormControlManifest } from '@/lib/forms/custom-controls/manifest'

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'tenant-1'
const manifest = (tag: string, version: string, targets?: string[]) => ({ manifest_version: 1, tag, name: tag, version, value: { type: 'string' }, ...(targets ? { targets } : {}) })

const library = () => fakeDb({
  form_controls: [
    { id: 'c-map', tenant_id: T, tag: 'acme-org-map', name: 'Org map' },
    { id: 'c-rate', tenant_id: T, tag: 'acme-rating', name: 'Rating' },
    { id: 'c-both', tenant_id: T, tag: 'acme-chart', name: 'Chart' },
    { id: 'c-other', tenant_id: 'tenant-2', tag: 'acme-org-map', name: 'Org map (other workspace)' },
  ],
  form_control_versions: [
    { tenant_id: T, control_id: 'c-map', version: '1.0.0', manifest: manifest('acme-org-map', '1.0.0', ['app']) },
    { tenant_id: T, control_id: 'c-map', version: '1.3.0', manifest: manifest('acme-org-map', '1.3.0', ['form', 'app']) },
    { tenant_id: T, control_id: 'c-rate', version: '2.0.0', manifest: manifest('acme-rating', '2.0.0') },
    { tenant_id: T, control_id: 'c-both', version: '1.0.0', manifest: manifest('acme-chart', '1.0.0', ['form', 'app']) },
    { tenant_id: 'tenant-2', control_id: 'c-other', version: '9.0.0', manifest: manifest('acme-org-map', '9.0.0', ['form']) },
  ],
})

const custom = (key: string, tag: string, version: string) => ({ key, type: 'custom', label: key, custom: { tag, version, value_type: 'string' } })

describe('compatible versions', () => {
  it('exact first, else the newest of the same major that is not older', () => {
    expect(compatibleVersion('1.0.0', ['1.0.0', '1.3.0'])).toBe('1.0.0')
    expect(compatibleVersion('1.1.0', ['1.0.0', '1.3.0', '2.0.0'])).toBe('1.3.0')
    expect(compatibleVersion('3.0.0', ['1.0.0'])).toBeNull()
    expect(pickCompatibleVersion('1.1.0', ['1.0.0', '1.2.0', '1.3.0'])).toBe('1.3.0')
  })
})

describe('formTargetErrors (pure)', () => {
  const lib = new Map([
    ['acme-org-map', { name: 'Org map', versions: { '1.0.0': manifest('acme-org-map', '1.0.0', ['app']), '1.3.0': manifest('acme-org-map', '1.3.0', ['form', 'app']) } }],
    ['acme-rating', { name: 'Rating', versions: { '2.0.0': manifest('acme-rating', '2.0.0') } }],
  ])
  it('names the field and the control of an app-only version', () => {
    const errors = formTargetErrors([{ tag: 'acme-org-map', version: '1.0.0', field_key: 'map' }], lib)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('field "map"')
    expect(errors[0]).toContain('"Org map" (<acme-org-map> 1.0.0)')
    expect(errors[0]).toContain('targets don\'t include "form"')
  })
  it('accepts form controls (default targets), form + app, a compatible form-capable version, and unknown controls', () => {
    expect(formTargetErrors([
      { tag: 'acme-rating', version: '2.0.0', field_key: 'r' },
      { tag: 'acme-org-map', version: '1.3.0', field_key: 'a' },
      { tag: 'acme-org-map', version: '1.2.0', field_key: 'b' },
      { tag: 'acme-missing', version: '1.0.0', field_key: 'c' },
      { tag: 'acme-rating', version: '9.0.0', field_key: 'd' },
    ], lib)).toEqual([])
  })
})

describe('on save (formReferenceProblems — every write path)', () => {
  it('rejects an app-only component with a clear validation error', async () => {
    const { errors } = await formReferenceProblems(library() as any, T, { fields: [custom('map', 'acme-org-map', '1.0.0'), custom('stars', 'acme-rating', '2.0.0')] }, null)
    expect(errors).toEqual([expect.stringMatching(/^field "map": the custom control "Org map" \(<acme-org-map> 1\.0\.0\) is an app widget only/)])
  })
  it('accepts form-capable controls; reads only this workspace\'s library', async () => {
    expect(await customControlTargetProblems(library() as any, T, [custom('a', 'acme-chart', '1.0.0'), custom('b', 'acme-org-map', '1.3.0'), custom('c', 'acme-rating', '2.0.0')])).toEqual([])
    // tenant-2's acme-org-map 9.0.0 lists "form"; tenant-1 has no 9.x, so nothing to judge (left to the frame's "not available").
    expect(await customControlTargetProblems(library() as any, T, [custom('x', 'acme-org-map', '9.0.0')])).toEqual([])
    expect(await customControlTargetProblems(library() as any, 'tenant-2', [custom('x', 'acme-org-map', '9.0.0')])).toEqual([])
  })
  it('forms without custom controls do not read the library', async () => {
    const db = { from: () => { throw new Error('should not read') } }
    expect(await customControlTargetProblems(db, T, [{ key: 't', type: 'text', label: 'T' }])).toEqual([])
  })
})

describe('existing forms that already use one still render (the "not available" document)', () => {
  const appOnly = parseFormControlManifest(manifest('acme-org-map', '1.0.0', ['app']))
  const formOnly = parseFormControlManifest(manifest('acme-rating', '2.0.0', ['form']))
  const both = parseFormControlManifest(manifest('acme-rating', '2.0.0'))
  it('forms and apps ask for their placement in the frame URL', () => {
    expect(frameUrl('acme-org-map', '1.0.0', { task: 't1', target: 'form' })).toBe('/form-controls/frame/acme-org-map/1.0.0?for=form&task=t1')
    expect(frameUrl('acme-org-map', '1.0.0', { target: 'app' })).toBe('/form-controls/frame/acme-org-map/1.0.0?for=app')
    expect(frameUrl('acme-org-map', '1.0.0')).toBe('/form-controls/frame/acme-org-map/1.0.0')
  })
  it('the route refuses the wrong placement with a readable message; library previews load anything', () => {
    expect(() => assertFrameTarget('Org map', appOnly, 'form')).toThrow(/"Org map" is not available on forms/)
    expect(() => assertFrameTarget('Rating', formOnly, 'app')).toThrow(/not available in apps/)
    expect(() => assertFrameTarget('Org map', appOnly, 'app')).not.toThrow()
    expect(() => assertFrameTarget('Rating', formOnly, 'form')).not.toThrow()
    expect(() => assertFrameTarget('Org map', appOnly, null)).not.toThrow()
    // No targets: forms and apps.
    expect(() => assertFrameTarget('Rating', both, 'app')).not.toThrow()
    expect(() => assertFrameTarget('Rating', both, 'form')).not.toThrow()
    try { assertFrameTarget('Org map', appOnly, 'form') } catch (e: any) { expect(e.status).toBe(403) }
  })
})
