/**
 * Form layout / design edits in small steps (lib/forms/patch.ts, and the
 * service lib/services/form-patch.ts that saves only the changed parts
 * through the forms_update / draft-save path).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyFormPatch, type FormContent } from '@/lib/forms/patch'

const field = (key: string, extra: Record<string, unknown> = {}) => ({ key, label: key.replace(/_/g, ' '), type: 'text', ...extra })

function form(): FormContent {
  return {
    fields: [field('first_name'), field('last_name'), field('email', { type: 'email', required: true }), field('phone'), field('notes', { type: 'textarea' })],
    layout: {
      rows: [
        { columns: 2, cells: [{ field_key: 'first_name', span: 1 }, { field_key: 'last_name', span: 1 }] },
        { columns: 1, cells: [{ field_key: 'email', span: 1 }] },
        { columns: 1, cells: [{ field_key: 'phone', span: 1 }] },
        { columns: 1, cells: [{ field_key: 'notes', span: 1 }] },
      ],
      application_mode: true,
    },
    theme: { source: 'custom', overrides: { radius: 8, colors: { light: { accent: '#112233', text: '#000000' } } } },
    buttons: null,
    header: null,
  }
}
const rowsOf = (layout: any) => layout.rows.filter((r: any) => r.cells.length).map((r: any) => `${r.cells.map((c: any) => `${c.field_key}${c.span > 1 ? `(${c.span})` : ''}`).join('|')}${r.section ? `§${r.section}` : ''}`)

describe('applyFormPatch: layout', () => {
  it('move_field before / after another field (same row when there is room, own row on request)', () => {
    const a = applyFormPatch(form(), [{ op: 'set_columns', key: 'email', columns: 2 }, { op: 'move_field', key: 'phone', after: 'email' }])
    expect(rowsOf(a.content.layout)).toEqual(['first_name|last_name', 'email|phone', 'notes'])
    expect(a.changed).toEqual(['layout'])
    const b = applyFormPatch(form(), [{ op: 'move_field', key: 'notes', before: 'first_name', new_row: true }])
    expect(rowsOf(b.content.layout)).toEqual(['notes', 'first_name|last_name', 'email', 'phone'])
    // Other layout keys are kept.
    expect((b.content.layout as any).application_mode).toBe(true)
    // Only the layout changed: fields / theme are not in the result.
    expect(b.content.fields).toBeUndefined()
    expect(b.content.theme).toBeUndefined()
  })

  it('set_span widens a field within its row', () => {
    const r = applyFormPatch(form(), [{ op: 'set_columns', key: 'email', columns: 3 }, { op: 'set_span', key: 'email', span: 3 }])
    expect(rowsOf(r.content.layout)).toContain('email(3)')
    expect((r.content.layout as any).application_mode).toBe(true)
  })

  it('add_section groups fields where the first one is, in columns; set_columns re-flows a section; remove_section keeps the fields', () => {
    const r = applyFormPatch(form(), [{ op: 'add_section', title: 'Contact details', field_keys: ['email', 'phone'], columns: 2 }])
    const layout = r.content.layout as any
    expect(layout.sections).toEqual([{ key: 'contact_details', title: 'Contact details' }])
    expect(rowsOf(layout)).toEqual(['first_name|last_name', 'email|phone§contact_details', 'notes'])
    const r2 = applyFormPatch({ ...form(), layout }, [{ op: 'set_columns', section: 'contact_details', columns: 1 }, { op: 'update_section', key: 'contact_details', style: 'plain', collapsible: true }])
    expect(rowsOf(r2.content.layout)).toEqual(['first_name|last_name', 'email§contact_details', 'phone§contact_details', 'notes'])
    expect((r2.content.layout as any).sections[0]).toMatchObject({ style: 'plain', collapsible: true })
    const r3 = applyFormPatch({ ...form(), layout: r2.content.layout }, [{ op: 'move_field', key: 'notes', section: 'contact_details' }, { op: 'remove_section', key: 'contact_details' }])
    expect(rowsOf(r3.content.layout)).toEqual(['first_name|last_name', 'email', 'phone', 'notes'])
    expect((r3.content.layout as any).sections).toEqual([])
  })

  it('a form without a stored layout starts from one row per field', () => {
    const r = applyFormPatch({ ...form(), layout: null }, [{ op: 'move_field', key: 'notes', before: 'first_name', new_row: true }])
    expect(rowsOf(r.content.layout)).toEqual(['notes', 'first_name', 'last_name', 'email', 'phone'])
  })

  it('bad ops are refused, naming the op', () => {
    expect(() => applyFormPatch(form(), [{ op: 'move_field', key: 'ghost', after: 'email' }])).toThrow(/ops\[0\]: no field with key "ghost"/)
    expect(() => applyFormPatch(form(), [{ op: 'move_field', key: 'email', before: 'phone', section: 'x' }])).toThrow(/one of before, after or section/)
    expect(() => applyFormPatch(form(), [{ op: 'set_columns', section: 'nope', columns: 2 }])).toThrow(/no section/)
    expect(() => applyFormPatch(form(), [{ op: 'update_field', key: 'email', set: { type: 'number' } }])).toThrow(/key and type stay/)
  })
})

describe('applyFormPatch: fields, theme, header, buttons', () => {
  it('update_field relabels / sets props without touching other fields', () => {
    const before = form()
    const r = applyFormPatch(before, [{ op: 'update_field', key: 'email', set: { label: 'Work email', placeholder: 'you@example.com' }, unset: ['required'] }])
    const fields = r.content.fields as any[]
    expect(fields[2]).toEqual({ key: 'email', label: 'Work email', type: 'email', placeholder: 'you@example.com' })
    fields.forEach((f, i) => { if (i !== 2) expect(f).toBe(before.fields[i]) })
    expect(r.content.layout).toBeUndefined()
  })

  it('theme set merges into the current overrides (other keys kept); unset removes a path; use workspace resets', () => {
    const r = applyFormPatch(form(), [{ op: 'theme', set: { colors: { light: { accent: '#0055AA' } }, density: 'compact', font: { source: 'google', family: 'Inter' } }, unset: ['colors.light.text'] }])
    expect(r.content.theme).toEqual({ source: 'custom', overrides: { radius: 8, colors: { light: { accent: '#0055AA' } }, density: 'compact', font: { source: 'google', family: 'Inter' } } })
    expect(r.changed).toEqual(['theme'])
    expect(applyFormPatch(form(), [{ op: 'theme', use: 'workspace' }]).content.theme).toEqual({ source: 'workspace' })
    // A saved theme: the patch starts from a copy of it.
    const saved = applyFormPatch({ ...form(), theme: { source: 'saved', theme_id: '6f1c2c0e-2b8a-4c55-9a43-0d2f6e3a9b10' } }, [{ op: 'theme', set: { radius: 12 } }], { savedThemeOverrides: { shadow: 'strong' } as any })
    expect(saved.content.theme).toEqual({ source: 'custom', overrides: { shadow: 'strong', radius: 12 } })
    expect(() => applyFormPatch(form(), [{ op: 'theme', set: { radius: 99 } }])).toThrow(/invalid theme/)
  })

  it('header and buttons patch by key (default buttons are copied first)', () => {
    const r = applyFormPatch(form(), [{ op: 'header', set: { title: 'Request access', align: 'center' } }, { op: 'update_button', id: 'submit', set: { label: 'Send request' } }])
    expect(r.content.header).toMatchObject({ enabled: true, title: 'Request access', align: 'center' })
    expect((r.content.buttons as any[]).find((b) => b.id === 'submit').label).toBe('Send request')
    expect(r.changed.sort()).toEqual(['buttons', 'header'])
  })
})

/* ── The service: only the changed parts reach the existing save paths ── */

const mocks = vi.hoisted(() => ({
  updateForm: vi.fn(),
  saveDesignDraft: vi.fn(),
  loadDesignDraft: vi.fn(),
  loadFormRow: vi.fn(),
}))
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig<typeof import('@/lib/services/_shared')>()), serviceRoleClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/services/forms', async (orig) => ({ ...(await orig<typeof import('@/lib/services/forms')>()), updateForm: mocks.updateForm }))
vi.mock('@/lib/services/form-design-drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/services/form-design-drafts')>()), saveDesignDraft: mocks.saveDesignDraft, loadDesignDraft: mocks.loadDesignDraft, loadFormRow: mocks.loadFormRow }))

import { patchForm } from '@/lib/services/form-patch'

const FORM = '6f1c2c0e-2b8a-4c55-9a43-0d2f6e3a9b11'
// A database with no rows (the Personal builder scope lookup finds no scoped role).
const emptyDb = (): any => {
  const chain: any = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve: (v: unknown) => void) => resolve({ data: [], error: null }) : () => chain) })
  return { from: () => chain }
}
const svc = (perms = ['forms.view', 'forms.edit']) => ({ supabase: emptyDb(), db: emptyDb(), tenantId: 't', actorId: 'u', permissions: new Set(perms), authKind: 'mcp', source: 'mcp' }) as any

describe('patchForm (service)', () => {
  beforeEach(() => {
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.loadFormRow.mockResolvedValue({ id: FORM, name: 'Access', version: 4, ...form() })
    mocks.updateForm.mockImplementation(async (_c: any, _id: string, input: any) => ({ id: FORM, version: 5, version_changed: true, ...input }))
  })

  it('published: sends only the changed part, pinned to the version it read; returns a summary, not the form', async () => {
    const out: any = await patchForm(svc(), FORM, { ops: [{ op: 'theme', set: { radius: 4 } }] })
    expect(mocks.updateForm).toHaveBeenCalledTimes(1)
    const [, , input, options] = mocks.updateForm.mock.calls[0]
    expect(Object.keys(input)).toEqual(['theme'])
    expect(options).toMatchObject({ expectedVersion: 4 })
    expect(out).toMatchObject({ saved_to: 'published', version: 5, changed_parts: ['theme'] })
    expect(out).not.toHaveProperty('fields')
  })

  it('draft: builds on the draft and saves it guarded on its updated_at', async () => {
    mocks.loadDesignDraft.mockResolvedValue({ ...form(), fields: [field('only_in_draft'), ...form().fields], updated_at: 'D1' })
    mocks.saveDesignDraft.mockResolvedValue({ mode: 'draft', draft: { updated_at: 'D2' }, publish_problems: [] })
    const out: any = await patchForm(svc(), FORM, { ops: [{ op: 'update_field', key: 'only_in_draft', set: { label: 'Draft field' } }], save_to: 'draft' })
    const [, , input] = mocks.saveDesignDraft.mock.calls[0]
    expect(Object.keys(input).sort()).toEqual(['expected_updated_at', 'fields'])
    expect(input.expected_updated_at).toBe('D1')
    expect(input.fields[0]).toMatchObject({ key: 'only_in_draft', label: 'Draft field' })
    expect(out).toMatchObject({ saved_to: 'draft', draft_updated_at: 'D2' })
  })

  it('a failing op saves nothing; a stale version is a conflict; a viewer is refused', async () => {
    await expect(patchForm(svc(), FORM, { ops: [{ op: 'move_field', key: 'ghost', after: 'email' }] })).rejects.toMatchObject({ code: 'validation_error' })
    await expect(patchForm(svc(), FORM, { ops: [{ op: 'theme', set: { radius: 4 } }], expected_version: 3 })).rejects.toMatchObject({ code: 'conflict' })
    await expect(patchForm(svc(['forms.view']), FORM, { ops: [{ op: 'theme', set: { radius: 4 } }] })).rejects.toMatchObject({ code: 'forbidden' })
    expect(mocks.updateForm).not.toHaveBeenCalled()
    expect(mocks.saveDesignDraft).not.toHaveBeenCalled()
  })
})
