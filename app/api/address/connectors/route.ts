import { NextResponse } from 'next/server'
import { fromSession } from '@/lib/services/context'
import { addressError } from '@/lib/address/route'

/** GET /api/address/connectors — the workspace's map connectors for designers' pickers (id, name, provider; no secrets). */

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ctx = await fromSession()
    const { listAddressConnectors } = await import('@/lib/services/address-lookup')
    return NextResponse.json({ connectors: await listAddressConnectors(ctx) }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return addressError(error, 'connectors')
  }
}
