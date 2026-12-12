/**
 * B2: "Save as new theme" — saved workspace themes (saved_workspace_themes,
 * migration 20270207100000) next to the applied theme, form themes saved as
 * a copy, and the "New theme…" starting points.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))

import { writeAudit } from '@/lib/audit-log'
import type { ServiceContext } from '@/lib/services/context'
import {
  deleteSavedWorkspaceTheme, getWorkspaceTheme, listSavedWorkspaceThemes, saveWorkspaceThemeAs, uniqueThemeName,
} from '@/lib/services/workspace-theme'
import { defaultWorkspaceTheme, presetToWorkspaceTheme } from '@/lib/theme/presets'
import { copyName, startNewTheme } from '@/components/settings/theme-designer/saved-themes'
import { formThemeCopyName } from '@/components/forms/forms-library'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const seed = () => createMemorySupabase({
  workspace_themes: [{ tenant_id: 'tenant-a', theme: { base_preset: 'night-drive' }, version: 3, updated_by: null, updated_at: '2026-10-01T00:00:00Z' }],
  saved_workspace_themes: [],
})
type Db = ReturnType<typeof seed>
const ctx = (db: Db, permissions: string[], tenantId = 'tenant-a'): ServiceContext => ({
  supabase: db as any, tenantId, actorId: 'user-1', permissions: new Set(permissions), authKind: 'api_key', source: 'api',
})

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://proj.supabase.co')
  vi.mocked(writeAudit).mockClear()
})

describe('saved workspace themes', () => {
  it('Save as new theme needs settings.edit and never changes the applied theme', async () => {
    const db = seed()
    await expect(saveWorkspaceThemeAs(ctx(db, ['settings.view']), { name: 'Mine', theme: defaultWorkspaceTheme() })).rejects.toMatchObject({ code: 'forbidden' })
    const saved = await saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'Lagoon for sales', theme: presetToWorkspaceTheme('lagoon')! })
    expect(saved).toMatchObject({ name: 'Lagoon for sales', theme: { meta: { name: 'Lagoon for sales' } } })
    expect((db.tables.saved_workspace_themes as any[])[0]).toMatchObject({ tenant_id: 'tenant-a', name: 'Lagoon for sales', created_by: 'user-1' })
    const applied = await getWorkspaceTheme(ctx(db, []))
    expect(applied.version).toBe(3)
    expect(applied.theme.meta.basePreset).toBe('night-drive')
    expect(writeAudit).toHaveBeenCalledTimes(1)
  })

  it('validates like the applied theme (schema and contrast) and names copies uniquely', async () => {
    const db = seed()
    const bad = { ...defaultWorkspaceTheme(), colors: { ...defaultWorkspaceTheme().colors, light: { ...defaultWorkspaceTheme().colors.light, sidebar: '#FFFFFF', sidebarText: '#FEFEFE' } } }
    await expect(saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'Bad', theme: bad })).rejects.toMatchObject({ code: 'validation_error' })
    await expect(saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: '<b>', theme: defaultWorkspaceTheme() })).rejects.toMatchObject({ code: 'validation_error' })
    await saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'Brand', theme: defaultWorkspaceTheme() })
    const second = await saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'brand', theme: defaultWorkspaceTheme() })
    expect(second.name).toBe('brand (2)')
  })

  it('lists the workspace\'s own saved themes; another workspace sees none', async () => {
    const db = seed()
    await saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'One', theme: defaultWorkspaceTheme() })
    expect((await listSavedWorkspaceThemes(ctx(db, []))).themes.map((t) => t.name)).toEqual(['One'])
    expect((await listSavedWorkspaceThemes(ctx(db, [], 'tenant-b'))).themes).toEqual([])
  })

  it('delete needs settings.edit; the applied theme is untouched', async () => {
    const db = seed()
    const saved = await saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'Gone', theme: defaultWorkspaceTheme() })
    await expect(deleteSavedWorkspaceTheme(ctx(db, ['settings.view']), saved.id)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(deleteSavedWorkspaceTheme(ctx(db, ['settings.edit'], 'tenant-b'), saved.id)).rejects.toMatchObject({ code: 'not_found' })
    expect(await deleteSavedWorkspaceTheme(ctx(db, ['settings.edit']), saved.id)).toEqual({ deleted: true, id: saved.id })
    expect(db.tables.saved_workspace_themes).toEqual([])
    expect((await getWorkspaceTheme(ctx(db, []))).version).toBe(3)
  })

  it('before the migration: the list is empty (not an error) and saving says which migration to apply', async () => {
    const missing = { code: '42P01', message: 'relation "public.saved_workspace_themes" does not exist' }
    const q: any = { select: () => q, eq: () => q, order: () => q, limit: () => q, then: (r: any) => Promise.resolve({ data: null, error: missing }).then(r) }
    const db = { from: () => q } as any
    expect(await listSavedWorkspaceThemes(ctx(db, []))).toEqual({ themes: [], available: false })
    await expect(saveWorkspaceThemeAs(ctx(db, ['settings.edit']), { name: 'X', theme: defaultWorkspaceTheme() })).rejects.toMatchObject({ status: 503, message: expect.stringContaining('20270207100000') })
  })

  it('uniqueThemeName', () => {
    expect(uniqueThemeName('Brand', [])).toBe('Brand')
    expect(uniqueThemeName('Brand', ['brand', 'Brand (2)'])).toBe('Brand (3)')
    expect(uniqueThemeName('  ', [])).toBe('Untitled theme')
  })
})

describe('designer starting points', () => {
  it('New theme starts from the draft, the default, a template or a saved theme, named, keeping the logos', () => {
    const current = { ...defaultWorkspaceTheme(), branding: { ...defaultWorkspaceTheme().branding, wordmark: 'Acme' } }
    const fromTemplate = startNewTheme('template:lagoon', 'Sales', current, [])
    expect(fromTemplate?.meta.name).toBe('Sales')
    expect(fromTemplate?.colors.light.primary).toBe(presetToWorkspaceTheme('lagoon')!.colors.light.primary)
    expect(fromTemplate?.branding).toEqual(current.branding)
    const saved = [{ id: 's1', name: 'Saved', description: null, theme: presetToWorkspaceTheme('night-drive')!, createdBy: null, createdAt: '', updatedAt: '' }]
    expect(startNewTheme('saved:s1', 'Night', current, saved)?.colors.light.primary).toBe(presetToWorkspaceTheme('night-drive')!.colors.light.primary)
    expect(startNewTheme('saved:nope', 'X', current, saved)).toBeNull()
    expect(startNewTheme('current', 'Copy', current, [])?.meta.name).toBe('Copy')
    expect(copyName('Brand')).toBe('Brand (copy)')
    expect(copyName('Brand (copy)')).toBe('Brand (copy)')
  })

  it('a form theme saved as new keeps the original and gets a distinct name', () => {
    expect(formThemeCopyName('Claims', 'Claims', ['Claims'])).toBe('Claims (copy)')
    expect(formThemeCopyName('Claims', 'Claims', ['Claims', 'Claims (copy)'])).toBe('Claims (copy) (2)')
    expect(formThemeCopyName('Claims dark', 'Claims', ['Claims'])).toBe('Claims dark')
  })
})
