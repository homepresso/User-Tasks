import type { NextRequest } from 'next/server'
import { handleAddressRequest } from '@/lib/address/route'

/** POST /api/address/details — the normalized address of a picked suggestion (lib/services/address-lookup.ts). */

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  return handleAddressRequest(request, 'details')
}
