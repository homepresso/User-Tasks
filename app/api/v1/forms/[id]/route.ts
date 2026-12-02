import { apiRoute } from '@/lib/api/route'
import { deleteFormEndpoint, getFormEndpoint, updateFormEndpoint } from '@/lib/api-schemas/forms'
import { deleteForm, getForm, updateForm } from '@/lib/services/forms'

/** GET /api/v1/forms/{id} — form with fields, layout, theme and usages (published; ?version=draft for editors). */
export const GET = apiRoute(getFormEndpoint, async ({ ctx, params, query }) =>
  ({ form: await getForm(ctx, params.id, { version: query.version }) }))

/** PATCH /api/v1/forms/{id} — partial update; a content change bumps the version (checks: dead buttons, names stored under their real name). */
export const PATCH = apiRoute(updateFormEndpoint, async ({ ctx, params, body }) => {
  const { checks, ...form } = await updateForm(ctx, params.id, body)
  return { form, ...(checks ? { checks } : {}) }
})

/** DELETE /api/v1/forms/{id} — 409 with the usages while a workflow uses the form. */
export const DELETE = apiRoute(deleteFormEndpoint, async ({ ctx, params }) => deleteForm(ctx, params.id))
