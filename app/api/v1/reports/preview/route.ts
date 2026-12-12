import { createClient, getCachedUser } from "@/lib/supabase/server";
import { sessionTenantId } from "@/lib/acting-tenant";
import { NextRequest, NextResponse } from "next/server";
import { validateApiKey, requireApiPermission } from "@/lib/api-auth";
import { normalizeReportConfig } from "@/lib/report-config";
import { executeReportPreview } from "@/lib/mcp/tools/reports";
import { executeReportCharts } from "@/lib/report-charts-server";
import { validTimeZone } from "@/lib/report-charts";
import { getUserPermissions } from "@/lib/permissions-server";
import { fromApiAuth } from "@/lib/services/context";
import { reportSourceAccess, sessionReportContext } from "@/lib/report-object-access";

/**
 * Every answer is computed now, with the caller's access: saved-report runs
 * have no server result cache (report_charts reads live — never the rollups
 * — and API reference sources call the reference directly, not through the
 * shared reference read cache). `?fresh=1` (a report's Refresh) is echoed
 * back, and responses are never stored by the browser or a proxy.
 */
const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest) {
  try {
    const apiAuth = await validateApiKey(request);
    let supabase: any;

    if (apiAuth.success) {
      const forbidden = requireApiPermission(apiAuth, "reports.view");
      if (forbidden) return forbidden;
      supabase = apiAuth.supabase;
    } else {
      supabase = await createClient();
      const user = await getCachedUser();
      if (!user)
        return NextResponse.json(
          { error: "Not authenticated" },
          { status: 401 },
        );
    }

    const body = normalizeReportConfig(await request.json());
    const dataSource = String(body.data_source ?? "").trim();
    if (!dataSource) {
      return NextResponse.json(
        { error: "Missing data source" },
        { status: 400 },
      );
    }

    let tenantId = apiAuth.success ? apiAuth.tenantId : undefined;
    let profileTimezone: string | null = null;
    if (!tenantId) {
      const user = await getCachedUser();
      tenantId = (await sessionTenantId(supabase)) ?? undefined;
      const { data: profile } = await supabase
        .from("users")
        .select("timezone")
        .eq("id", user?.id)
        .single();
      profileTimezone = profile?.timezone ?? null;
    }
    if (!tenantId)
      return NextResponse.json({ error: "No tenant" }, { status: 403 });

    // Session callers: their roles in the current workspace (agent runs
    // need agents.view, workflow variable columns workflows.view).
    const permissions = apiAuth.success ? apiAuth.permissions : await getUserPermissions();
    // An API key's data table scope applies to reports too (as on data_rows_*).
    const scopedTableIds = apiAuth.success ? apiAuth.scopes?.table_ids : undefined;
    // Summary chart time buckets: ?timezone= (the viewer's browser zone),
    // else the user's profile zone, else UTC.
    // The person reading (UserTasks instance sources: instance admins only; a tenant-wide key has none).
    const actorId = apiAuth.success
      ? (apiAuth.keyType === "user" ? apiAuth.actingUserId ?? null : null)
      : (await getCachedUser())?.id ?? null;
    const timezone =
      validTimeZone(request.nextUrl.searchParams.get("timezone")) ??
      validTimeZone(profileTimezone) ??
      "UTC";

    try {
      // Object grants: a source over a table / integration the reader has no grant on reads as unknown.
      const access = await reportSourceAccess(apiAuth.success
        ? fromApiAuth(apiAuth)
        : sessionReportContext({ supabase, tenantId, userId: String(actorId ?? ""), permissions }));
      const [preview, charts] = await Promise.all([
        executeReportPreview(supabase, tenantId, body as any, scopedTableIds, permissions, { actorId, access }),
        body.charts?.length
          ? executeReportCharts(supabase, tenantId, body as any, { scopedTableIds, permissions, timezone, actorId, access })
          : Promise.resolve(null),
      ]);
      const fresh = request.nextUrl.searchParams.get("fresh") === "1";
      return NextResponse.json({
        data: preview.data,
        total: preview.total,
        available_columns: preview.available_columns,
        joins: preview.joins,
        // An API reference source that stopped at its row limit: the note to show.
        ...("truncated" in preview && preview.truncated ? { truncated: true, notice: preview.notice } : {}),
        ...(charts ? { charts, timezone } : {}),
        ...(fresh ? { fresh: true, generated_at: new Date().toISOString() } : {}),
      }, { headers: NO_STORE });
    } catch (error: any) {
      return NextResponse.json(
        { error: error?.message ?? "Query failed" },
        { status: 400 },
      );
    }
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message ?? "Failed to preview report" },
      { status: 500 },
    );
  }
}
