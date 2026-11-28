/* eslint-disable @typescript-eslint/no-explicit-any -- stored request_config is untyped JSON */
import type { ConnectorDefinition, ReferenceRisk } from './registry'

/**
 * Risk of an integration reference (ReferenceTemplate.risk), as stored on
 * generated references (request_config.risk) and used by:
 *
 *  - agents: a tool whose reference is 'destructive' always waits for a
 *    person's approval; a 'read' reference is not side-effecting for the
 *    "every tool" approval setting (lib/agent-executor toolNeedsApproval);
 *  - MCP: integrations_execute_reference refuses a 'destructive' reference
 *    unless the caller passes confirm: true.
 *
 * Client-safe (no server imports): the agent designer uses it too.
 */

export type { ReferenceRisk }

export const REFERENCE_RISKS: readonly ReferenceRisk[] = ['read', 'write', 'destructive']

export function normalizeReferenceRisk(value: unknown): ReferenceRisk | null {
  return typeof value === 'string' && (REFERENCE_RISKS as readonly string[]).includes(value) ? (value as ReferenceRisk) : null
}

/**
 * The risk of a stored reference: its connector template's current risk
 * (when the definition is given and the reference came from one), else the
 * risk stored when it was generated, else null (unknown).
 */
export function referenceRisk(
  ref: { request_config?: any } | null | undefined,
  definition?: Pick<ConnectorDefinition, 'referenceTemplates'> | null,
): ReferenceRisk | null {
  const rc = ref?.request_config
  if (!rc || typeof rc !== 'object') return null
  const key = rc.connector_template?.key
  if (definition && typeof key === 'string') {
    const template = definition.referenceTemplates.find((t) => t.key === key)
    const fromTemplate = normalizeReferenceRisk(template?.risk)
    if (fromTemplate) return fromTemplate
  }
  return normalizeReferenceRisk(rc.risk)
}

/** A call a person must approve before an agent runs it. */
export function riskRequiresApproval(risk: ReferenceRisk | null | undefined): boolean {
  return risk === 'destructive'
}

/** A call MCP clients must confirm (confirm: true). */
export function riskRequiresConfirmation(risk: ReferenceRisk | null | undefined): boolean {
  return risk === 'destructive'
}

export const DESTRUCTIVE_CONFIRM_MESSAGE =
  'This reference is destructive (it deletes, terminates, changes access or writes secrets): call it again with confirm: true to run it'
