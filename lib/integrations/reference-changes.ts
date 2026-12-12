/* eslint-disable @typescript-eslint/no-explicit-any -- stored request_config is untyped JSON */
import { isWriteReference } from '@/lib/custom-references/types'
import { referenceRisk } from '@/lib/connectors/reference-risk'

/**
 * Does running this reference change data? (pure, client-safe;
 * __tests__/reference-changes.test.ts) — a custom reference of a write kind,
 * or a connector reference whose risk is write / destructive (stored on the
 * reference, e.g. Firebase Set Document / Delete Documents). Silent runs
 * (Load sample, designer tests, app widgets) refuse these and run everything
 * else with the executor's readOnly flag; only an explicit, confirmed "Run
 * test" by someone with Manage references runs them for real.
 */
export function referenceChangesData(ref: { request_config?: any } | null | undefined): 'write' | 'destructive' | null {
  const risk = referenceRisk(ref)
  if (risk === 'destructive') return 'destructive'
  if (risk === 'write' || isWriteReference(ref)) return 'write'
  return null
}

/** The refusal for a silent run of a reference that changes data. */
export function changesDataMessage(kind: 'write' | 'destructive', what: string): string {
  return `This reference ${kind === 'destructive' ? 'is destructive (it deletes or changes access)' : 'changes data'} — ${what}`
}
