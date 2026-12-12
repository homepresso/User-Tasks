/**
 * Layout / design edits to a form in small steps (POST /api/v1/forms/{id}/patch,
 * MCP forms_patch, the in-app Agent) — no resending of the fields, the
 * layout or the theme, whatever the form's size.
 *
 * Reads the form (or its working draft), applies the ops in memory
 * (lib/forms/patch.ts) and saves only the parts that changed through the
 * same path as forms_update: updateForm (a new version; validation, button
 * and reference checks, accessibility gate, audit, sync) or, with save_to
 * "draft", saveDesignDraft (the working draft). Both are guarded against a
 * save made in between (the version / the draft's updated_at): 409, nothing
 * saved.
 */

import { requireDesignAccess } from './design-access'
import { requirePerm, ServiceError, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'
import { buttonCheckResult, resolveThemeOverrides, updateForm } from './forms'
import { loadDesignDraft, loadFormRow, saveDesignDraft } from './form-design-drafts'
import { applyFormPatch, FormPatchError, type FormPatchOp } from '@/lib/forms/patch'
import { parseFormThemeRef } from '@/lib/forms/form-theme'

export interface FormPatchInput {
  ops: FormPatchOp[]
  /** published (default): a new version at once; draft: the working draft. */
  save_to?: 'published' | 'draft'
  /** published: the version you read (409 when the form moved on). */
  expected_version?: number
  /** draft: the draft's updated_at you read (409 when someone saved it since). */
  expected_updated_at?: string | null
}

export async function patchForm(ctx: ServiceContext, formId: string, input: FormPatchInput, options: { wireButtons?: boolean } = {}) {
  const toDraft = input.save_to === 'draft'
  if (toDraft) await requireDesignAccess(ctx, 'form', formId)
  else requirePerm(ctx, 'forms.edit')
  const db = await serviceRoleClient(ctx)
  const form = await loadFormRow(db, ctx.tenantId, formId)
  const draft = toDraft ? await loadDesignDraft(ctx, formId) : null
  if (!toDraft && input.expected_version !== undefined && form.version !== input.expected_version) {
    throw new ServiceError('conflict', `The form is now on version ${form.version} (you read version ${input.expected_version}). Read it again and retry.`, { status: 409, details: { version: form.version } })
  }
  if (toDraft && input.expected_updated_at && (draft?.updated_at ?? null) !== input.expected_updated_at) {
    throw new ServiceError('conflict', 'The form\'s draft was saved since you read it. Read it again and retry.', { status: 409, details: { draft_updated_at: draft?.updated_at ?? null } })
  }
  const base = (draft ?? form) as { fields: unknown; layout: unknown; theme: unknown; buttons: unknown; header: unknown }

  // A theme set / unset on a form using a saved theme starts from a copy of that theme.
  const ref = parseFormThemeRef(base.theme)
  const themeEdit = (input.ops ?? []).some((op) => op?.op === 'theme' && (op.set !== undefined || (op.unset?.length ?? 0) > 0))
  const savedThemeOverrides = ref.source === 'saved' && themeEdit ? await resolveThemeOverrides(db, ctx.tenantId, ref) : null

  let patched: ReturnType<typeof applyFormPatch>
  try {
    patched = applyFormPatch({
      fields: Array.isArray(base.fields) ? base.fields : [], layout: base.layout ?? null, theme: base.theme, buttons: base.buttons ?? null, header: base.header ?? null,
    }, input.ops, { savedThemeOverrides })
  } catch (error) {
    if (error instanceof FormPatchError) throw ServiceError.validation(error.message)
    throw error
  }

  if (toDraft) {
    const saved = await saveDesignDraft(ctx, formId, { ...patched.content, expected_updated_at: draft?.updated_at ?? null }, { wireButtons: options.wireButtons })
    if (saved.mode === 'draft') {
      return {
        form_id: formId, saved_to: 'draft' as const, applied: patched.applied, changed_parts: patched.changed,
        draft_updated_at: saved.draft.updated_at, published_version: form.version, publish_problems: saved.publish_problems,
        ...buttonCheckResult(saved.checks),
      }
    }
    return {
      form_id: formId, saved_to: 'published' as const, applied: patched.applied, changed_parts: patched.changed,
      version: saved.form.version, version_changed: saved.form.version_changed, ...buttonCheckResult(saved.form.checks),
    }
  }
  const saved = await updateForm(ctx, formId, patched.content, { wireButtons: options.wireButtons, expectedVersion: form.version })
  return {
    form_id: formId, saved_to: 'published' as const, applied: patched.applied, changed_parts: patched.changed,
    version: saved.version, version_changed: saved.version_changed, ...buttonCheckResult(saved.checks),
  }
}
