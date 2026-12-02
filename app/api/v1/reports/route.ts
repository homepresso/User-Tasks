import { NextRequest } from 'next/server'
import { validateApiKey, requireApiPermission, ok, err, parsePagination } from '@/lib/api-auth'
import { normalizeReportConfig } from '@/lib/report-config'
import { reportShareDenied, scopeReportRead } from '@/lib/reports-access'
import { normalizeTagList, tagFilterValues, TagListError } from '@/lib/tags/normalize'
import { selectWithTags } from '@/lib/services/tags-column'
import { fromApiAuth, isServiceError } from '@/lib/services/context'
import { assertReportSourcesAllowed, filterReportsForContext, reportSourceAccess } from '@/lib/report-object-access'

export async function GET(request: NextRequest) {
  const auth = await validateApiKey(request)
  if (!auth.success) return auth.response
  const forbidden = requireApiPermission(auth, 'reports.view')
  if (forbidden) return forbidden
  const { tenantId, supabase } = auth

  const params = request.nextUrl.searchParams
  const { limit, offset } = parsePagination(params)
  const shared = params.get('shared')
  const category = params.get('category')
  const tagValues = tagFilterValues(params.get('tag'))

  const run = (columns: string) => {
    let query = scopeReportRead((supabase as any)
      .from('reports')
      .select(columns, { count: 'exact' })
      .eq('tenant_id', tenantId), auth.actingUserId)
      .order('updated_at', { ascending: false })

    if (shared === 'true') query = query.eq('is_shared', true)
    if (shared === 'false') query = query.or('is_shared.is.null,is_shared.eq.false')
    if (category) query = query.eq('category', category)
    if (tagValues.length) query = query.overlaps('tags', tagValues)
    if (offset > 0) query = query.range(offset, offset + (limit ?? 1000) - 1)
    else if (limit) query = query.limit(limit)
    return query
  }

  // tags arrive with migration 20270122150000_tags_everywhere: read without them until it is applied.
  const { data, count, error } = await selectWithTags('id, name, description, category, is_shared, config, created_at, updated_at', run)
  if (error) return err(error.message, 500)

  // Object grants: restricted reports (and reports over restricted tables) are left out for people without a grant.
  const rows = (data ?? []) as any[]
  const reports = await filterReportsForContext(fromApiAuth(auth), rows)
  return ok({ reports, total: Math.max(0, (count ?? 0) - (rows.length - reports.length)) })
}

export async function POST(request: NextRequest) {
  const auth = await validateApiKey(request)
  if (!auth.success) return auth.response
  const forbidden = requireApiPermission(auth, 'reports.create')
  if (forbidden) return forbidden
  const { tenantId, supabase, actingUserId } = auth

  const body = await request.json()
  const name = String(body.name ?? '').trim()
  if (!name) return err('name is required')

  const config = normalizeReportConfig(body.config ?? {})
  let tags: string[]
  try { tags = normalizeTagList(body.tags) } catch (e) { return err(e instanceof TagListError ? e.message : 'Invalid tags') }
  try {
    await assertReportSourcesAllowed(supabase, tenantId, config, await reportSourceAccess(fromApiAuth(auth)), auth.scopes?.table_ids)
  } catch (e) { return err(isServiceError(e) ? e.message : (e as Error).message, isServiceError(e) ? e.status : 400) }

  const { data, error } = await (supabase as any)
    .from('reports')
    .insert({
      tenant_id: tenantId,
      created_by: actingUserId ?? null,
      name,
      description: String(body.description ?? '').trim() || null,
      category: String(body.category ?? '').trim() || null,
      is_shared: body.is_shared === true,
      config,
      ...(tags.length ? { tags } : {}),
    })
    .select('*')
    .single()

  if (error) return err(error.message, 500)
  return ok({ report: data }, 201)
}
