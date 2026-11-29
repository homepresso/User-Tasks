import { NextRequest, NextResponse } from 'next/server'
import { createClient, getCachedUser } from '@/lib/supabase/server'
import { getUserPermissions } from '@/lib/permissions-server'
import { getCurrentTenantId } from '@/lib/get-user-id'
import { writeAudit } from '@/lib/audit-log'

/**
 * Excel export for report tables, synchronous. The report Export button now
 * runs the same build as a background job (`report.export`,
 * lib/user-jobs/kinds/reports.ts); this route stays for existing callers.
 * The browser posts the rows it is showing (already flattened to column
 * label → value) and gets an .xlsx back. Session auth + reports.view; the
 * rows are the caller's own data, nothing is read from the database here.
 */

export const dynamic = 'force-dynamic'

const MAX_BODY_BYTES = 20 * 2 ** 20

function safeFilename(raw: unknown): string {
  const name = String(raw ?? '').replace(/[^\w.\- ]+/g, '').trim().slice(0, 100)
  return name || 'report'
}


export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const perms = await getUserPermissions()
  if (!perms.has('reports.view')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const length = Number(request.headers.get('content-length') ?? 0)
  if (length > MAX_BODY_BYTES) return NextResponse.json({ error: 'Export too large' }, { status: 413 })
  let body: { filename?: unknown; columns?: unknown; rows?: unknown }
  try {
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) return NextResponse.json({ error: 'Export too large' }, { status: 413 })
    body = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const columns = Array.isArray(body.columns) ? body.columns.map((c) => String(c ?? '')) : null
  const rows = Array.isArray(body.rows) ? body.rows : null
  // Array-of-arrays keeps column order and duplicate labels intact.
  const { buildReportWorkbook, maxReportColumns, maxReportRows } = await import('@/lib/user-jobs/kinds/reports')
  const tenantId = await getCurrentTenantId()
  const maxColumns = maxReportColumns()
  const maxRows = maxReportRows(tenantId)
  if (!columns || columns.length === 0 || columns.length > maxColumns || !rows || rows.length > maxRows) {
    return NextResponse.json({ error: `columns (1-${maxColumns}) and rows (up to ${maxRows}) are required` }, { status: 400 })
  }
  const buffer = await buildReportWorkbook(columns, rows)
  const xl = await import('@/lib/excel')

  const filename = safeFilename(body.filename)
  if (tenantId) {
    await writeAudit({
      supabase, tenantId, actorId: user.id, objectType: 'report', objectId: 'excel', action: 'export',
      summary: `Exported "${filename}" to Excel (${rows.length} rows)`, metadata: { rows: rows.length, columns: columns.length, via: 'session' },
    })
  }
  return new NextResponse(buffer as Uint8Array<ArrayBuffer>, {
    headers: {
      'Content-Type': xl.EXCEL_MIME,
      'Content-Disposition': `attachment; filename="${filename}.xlsx"`,
      'Cache-Control': 'no-store',
    },
  })
}
