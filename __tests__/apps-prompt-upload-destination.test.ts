/**
 * Prompt file fields with a destination: the person's own pending uploads go
 * to the connector's upload reference named in the SAVED rule; the value is
 * the list of https URLs. Everything else is refused before anything is sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig<object>()), audit: vi.fn() }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { destinationInput, promptUploadDeps, storePromptFiles } from '@/lib/services/app-prompt-uploads'
import { promptFieldSchema } from '@/lib/apps/schema'
import { workflowActions } from '@/lib/apps/button-rules'
import { actionPath } from '@/components/apps/runtime'

const T = '0e000000-0000-4000-8000-0000000b1001'
const ME = '0e000000-0000-4000-8000-0000000b1011'
const OTHER = '0e000000-0000-4000-8000-0000000b1012'
const WF = '0e000000-0000-4000-8000-0000000b1c01'
const REF = '0e000000-0000-4000-8000-0000000b1r01'.replace('r', 'e')
const F1 = '0e000000-0000-4000-8000-0000000b1f01'.replace('f', 'a')
const F2 = '0e000000-0000-4000-8000-0000000b1f02'.replace('f', 'a')
const F3 = '0e000000-0000-4000-8000-0000000b1f03'.replace('f', 'a')

const field = promptFieldSchema.parse({ name: 'photos', label: 'Photos', kind: 'file', files: { max_files: 5, types: ['images'] }, destination: { kind: 'reference', reference_id: REF, file_input: 'file', inputs: { path: 'class_images/{{uuid}}-{{file.name}}', class_id: '{{prompt.class_id}}' }, url_path: 'downloadUrl' } })
const rule = { id: 'btn-x', enabled: true, when: { type: 'button_click', widget: 'actions', button: 0 }, then: workflowActions({ workflow_id: WF, prompt: { title: 'Photos', fields: [field] }, inputs: { photos: '{{prompt.photos}}' } }, 'Save', 0), on_error_actions: [] } as any
let calls: any[] = []

beforeEach(() => {
  calls = []
  const fake = createFakeSupabase({
    form_files: [
      { id: F1, tenant_id: T, name: 'Pottery wheel.jpg', size: 1000, mime_type: 'image/jpeg', uploaded_by: ME, context_kind: 'start', workflow_id: WF, status: 'pending' },
      { id: F2, tenant_id: T, name: 'b.png', size: 10, mime_type: 'image/png', uploaded_by: OTHER, context_kind: 'start', workflow_id: WF, status: 'pending' },
      { id: F3, tenant_id: T, name: 'c.png', size: 10, mime_type: 'image/png', uploaded_by: ME, context_kind: 'start', workflow_id: WF, status: 'bound' },
    ],
    integration_references: [{ id: REF, tenant_id: T, name: 'Firebase Storage: Upload File', inputs: [{ name: 'file' }, { name: 'path' }, { name: 'class_id' }] }],
  })
  promptUploadDeps.loadRule = (async () => ({ rule, role: 'contributor', app: { id: 'app1', name: 'A' }, page: { id: 'p1', title: 'P' } })) as never
  promptUploadDeps.db = (async () => fake.client) as never
  promptUploadDeps.sourceAccess = (async () => {}) as never
  promptUploadDeps.executeReference = (async (opts: any) => { calls.push(opts); return { status: 200, data: { downloadUrl: `https://firebasestorage.example/${opts.inputValues.path}` } } }) as never
})

const ctx = (actorId = ME) => ({ authKind: 'session', actorId, tenantId: T }) as any
const input = (patch: Record<string, unknown> = {}) => ({ rule_id: 'btn-x', path: actionPath(rule, rule.then[0])!, field: 'photos', file_ids: [F1], values: { class_id: 'cls-9' }, ...patch }) as any

describe('prompt upload destination', () => {
  it('sends each own pending upload to the saved upload reference; returns the URLs', async () => {
    expect(rule.then[0].type).toBe('prompt')
    const out = await storePromptFiles(ctx(), 'app', input())
    expect(out.urls).toHaveLength(1)
    expect(out.urls[0]).toMatch(/^https:\/\/firebasestorage\.example\/class_images\/[0-9a-f-]{36}-Pottery-wheel\.jpg$/)
    expect(calls[0].referenceId).toBe(REF)
    expect(JSON.parse(calls[0].inputValues.file)).toMatchObject({ id: F1 })
    expect(calls[0].inputValues.class_id).toBe('cls-9')
  })
  it('refuses another person’s file, a bound file, viewers, unknown fields and API keys — before sending anything', async () => {
    await expect(storePromptFiles(ctx(), 'app', input({ file_ids: [F1, F2] }))).rejects.toThrow(/isn’t an upload of yours/)
    await expect(storePromptFiles(ctx(), 'app', input({ file_ids: [F3] }))).rejects.toThrow(/isn’t an upload of yours/)
    await expect(storePromptFiles(ctx(), 'app', input({ field: 'other' }))).rejects.toThrow(/no file field/)
    await expect(storePromptFiles({ ...ctx(), authKind: 'api_key' }, 'app', input())).rejects.toThrow(/signed-in person/)
    promptUploadDeps.loadRule = (async () => ({ rule, role: 'viewer', app: { id: 'app1' }, page: null })) as never
    await expect(storePromptFiles(ctx(), 'app', input())).rejects.toThrow(/read-only/)
    expect(calls).toHaveLength(0)
  })
  it('a response without an https URL is an error', async () => {
    promptUploadDeps.executeReference = (async () => ({ status: 200, data: { ok: true } })) as never
    await expect(storePromptFiles(ctx(), 'app', input())).rejects.toThrow(/no https URL at “downloadUrl”/)
  })
  it('destination input templates', () => {
    expect(destinationInput('a/{{file.ext}}/{{index}}-{{uuid}}', { id: 'i', name: 'My Photo.JPG', mime_type: 'image/jpeg', size: 3 }, { uuid: 'u', index: 2, values: {} })).toBe('a/jpg/2-u')
    expect(destinationInput('{{prompt.missing}}x', { id: 'i', name: 'n', mime_type: 'm', size: 1 }, { uuid: 'u', index: 1, values: {} })).toBe('x')
  })
})
