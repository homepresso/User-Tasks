'use client'

import { applyClientLimits } from '@/lib/limits/state'

/**
 * Hands the browser the effective values of the limits client code checks
 * (upload sizes, import rows …) for the signed-in workspace, so client-side
 * checks and hints match the server (lib/limits/server: clientLimits).
 * Applied during render (idempotent, browser only), before any child reads.
 */
export function ClientLimitsBridge({ values }: { values: Record<string, number> }) {
  applyClientLimits(values)
  return null
}
