/**
 * Binds every write confirmation card to the exact call it showed (security
 * review 2026-11-29 finding 10). A confirmed write used to run with the
 * arguments in the browser-held history: a tampered client or extension
 * could confirm something other than what the card showed.
 *
 * The engine signs (call id, tool, canonical arguments, expiry) with the
 * internal signing key and puts it on the card's ticket; the panel sends the
 * ticket back with the decision and the engine refuses an approval whose
 * arguments no longer match. A tool that issues its own ticket (workflow
 * runs: lib/assistants/tools/workflow-run.ts) keeps it: the card carries
 * `<tool ticket>~<binding>` and the tool receives its own part.
 *
 * Without a signing key (never on a configured server) cards are not bound.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { currentSigningKey, signingKeys } from '@/lib/config/signing'
import { canonicalJson } from '@/lib/workflow-initiator'

export const CARD_BINDING_TTL_MS = 24 * 60 * 60 * 1000
const PREFIX = 'b1'
const SEPARATOR = '~'

function mac(key: Buffer, toolCallId: string, tool: string, args: Record<string, unknown>, expires: number): string {
  return createHmac('sha256', key).update(['assistant_card', toolCallId, tool, canonicalJson(args), String(expires)].join('\n')).digest('hex')
}

/** The card ticket: the tool's own ticket (if any) with the binding appended. Unchanged without a signing key. */
export function bindCardTicket(toolTicket: string | undefined, toolCallId: string, tool: string, args: Record<string, unknown>, now: number = Date.now()): string | undefined {
  const key = currentSigningKey()?.key
  if (!key) return toolTicket
  const expires = now + CARD_BINDING_TTL_MS
  const binding = `${PREFIX}.${expires}.${mac(key, toolCallId, tool, args, expires)}`
  return toolTicket ? `${toolTicket}${SEPARATOR}${binding}` : binding
}

export type BindingCheck = { ok: true; toolTicket: string | null } | { ok: false }

/**
 * Does the decision's ticket bind this exact call? Returns the tool's own
 * ticket part for the tool to verify. Without a signing key every decision
 * passes (cards were not bound either).
 */
export function checkCardTicket(ticket: string | null | undefined, toolCallId: string, tool: string, args: Record<string, unknown>, now: number = Date.now()): BindingCheck {
  const keys = signingKeys()
  if (!keys.length) return { ok: true, toolTicket: ticket ?? null }
  const text = String(ticket ?? '')
  const at = text.lastIndexOf(SEPARATOR)
  const binding = at >= 0 ? text.slice(at + 1) : text
  const toolTicket = at >= 0 ? text.slice(0, at) : null
  const m = /^b1\.(\d{10,16})\.([0-9a-f]{64})$/.exec(binding)
  if (!m) return { ok: false }
  const expires = Number(m[1])
  if (!Number.isFinite(expires) || expires < now || expires > now + CARD_BINDING_TTL_MS + 60_000) return { ok: false }
  const given = Buffer.from(m[2], 'hex')
  for (const { key } of keys) {
    const expected = Buffer.from(mac(key, toolCallId, tool, args, expires), 'hex')
    if (expected.length === given.length && timingSafeEqual(expected, given)) return { ok: true, toolTicket }
  }
  return { ok: false }
}

export const CARD_MISMATCH_MESSAGE = 'This confirmation does not match the change that was shown (the request was altered after the card, or the card expired). Nothing was changed. Call the tool again to show the person a fresh card.'
