import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { ServiceError } from '@/lib/services/context'
import { anonymousRequest, NO_STORE, publicError, readJson } from '@/lib/public-forms/route'

/**
 * Address suggestions / details on a public form: only fields whose designer
 * turned on "Suggestions on public links" (lib/services/address-lookup.ts).
 * The form is the one the token resolves to — never one from the request.
 */

export const dynamic = 'force-dynamic'

const Body = z.object({
  op: z.enum(['autocomplete', 'details']),
  field_key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
  query: z.string().max(400).optional(),
  id: z.string().min(1).max(2000).optional(),
  session_token: z.string().max(64).nullable().optional(),
  country: z.string().max(8).nullable().optional(),
}).strict()

export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  try {
    const parsed = Body.safeParse(await readJson(request, 8_000))
    if (!parsed.success) throw ServiceError.validation('Invalid request')
    const { ctx, resolved } = await anonymousRequest(request, token)
    const svc = await import('@/lib/services/address-lookup')
    const source = { kind: 'form' as const, form_id: resolved.formId }
    const body = parsed.data
    const result = body.op === 'autocomplete'
      ? await svc.addressSuggest(ctx, source, { field_key: body.field_key, query: body.query, session_token: body.session_token, country: body.country })
      : await svc.addressDetails(ctx, source, { field_key: body.field_key, id: body.id ?? '', session_token: body.session_token, country: body.country })
    return NextResponse.json(result, { headers: NO_STORE })
  } catch (error) {
    return publicError(error, 'Address suggestions are not available right now', 'address')
  }
}
