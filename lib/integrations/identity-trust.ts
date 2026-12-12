/**
 * Who may choose the identity a reference call acts as (the Firebase
 * connector's as_uid / as_user / auth inputs — lib/connectors/firebase/acting).
 *
 * Only people who can edit the reference or its connector: Manage
 * references, plus the Edit grant on the integration when it is restricted.
 * Everyone else — app viewers, form visitors, agents (inputs an LLM wrote),
 * people with only Test integrations + Execute — runs with
 * `inputTrust: { fixed }` (lib/reference-executor), where only input values
 * a designer saved (`fixed`) are trusted.
 */
import type { AnySupabaseClient } from '@/lib/services/context'

export type InputTrust = { fixed: readonly string[] } | undefined

/** Nobody vouches for any input value. */
export const UNTRUSTED_INPUTS: { fixed: readonly string[] } = Object.freeze({ fixed: Object.freeze([]) as readonly string[] })

/** undefined (trusted) when userId may edit references of this integration; else UNTRUSTED_INPUTS. */
export async function identityInputTrust(
  db: AnySupabaseClient,
  tenantId: string,
  userId: string | null | undefined,
  permissions: ReadonlySet<string> | null | undefined,
  integrationId: string | null | undefined,
): Promise<InputTrust> {
  // null permissions = an ungated (standalone / test) context: as before.
  if (permissions === null) return undefined
  if (!userId || !permissions?.has('integrations.manage_references')) return UNTRUSTED_INPUTS
  if (!integrationId) return undefined
  const { userMayAccess } = await import('@/lib/services/object-access')
  const access = await userMayAccess(db, tenantId, userId, 'integration', integrationId, 'edit', { permissions: new Set(permissions) })
  return access.ok ? undefined : UNTRUSTED_INPUTS
}

/**
 * Designer-saved input mappings → the names whose value is fixed (no
 * {{template}} the person running it can fill). `allowTokens`: tokens the
 * server resolves itself and the person cannot choose (e.g. {{me_id}}).
 */
export function fixedInputNames(mappings: Record<string, unknown> | null | undefined, allowTokens: RegExp | null = null): string[] {
  const out: string[] = []
  for (const [name, value] of Object.entries(mappings ?? {})) {
    if (typeof value !== 'string') continue
    const tokens = value.match(/\{\{[^}]*\}\}/g) ?? []
    if (tokens.every((t) => allowTokens?.test(t))) out.push(name)
  }
  return out
}
