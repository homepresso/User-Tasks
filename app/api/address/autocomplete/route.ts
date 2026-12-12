import type { NextRequest } from 'next/server'
import { handleAddressRequest } from '@/lib/address/route'

/** POST /api/address/autocomplete — address suggestions for a saved Address autocomplete field (lib/services/address-lookup.ts). */

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  return handleAddressRequest(request, 'autocomplete')
}
