import { NextRequest, NextResponse } from "next/server"
import { requireServiceAuth } from "@/lib/cron-auth"
import { processDelegations } from "@/lib/jobs/delegations"

/** Cron endpoint: out of office / delegation moves and returns (logic in lib/jobs/delegations.ts). */
export async function POST(request: NextRequest) {
  const unauthorized = requireServiceAuth(request)
  if (unauthorized) return unauthorized

  try {
    return NextResponse.json(await processDelegations())
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 })
  }
}

// Vercel crons issue GET; expose the same handler so the scheduled job reaches it.
export { POST as GET }
