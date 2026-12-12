/**
 * One-time secrets of workflow runs (lib/workflow-secrets.ts): the encrypted
 * copy a run keeps of each sensitive variable, for
 *
 *  - the person who started the run (the recipient): revealRunSecret()
 *    returns the value ONCE, before it expires (about ten minutes), then
 *    marks the row consumed and wipes the ciphertext; anyone else, a second
 *    read, or a read after expiry is refused;
 *  - the run itself when it waits and resumes before then
 *    (loadRunSecrets puts the values back in the in-memory store).
 *
 * Table workflow_run_secrets (migration 20270211100000_workflow_run_secrets):
 * service role only (RLS on, no policies for signed-in users or anon); the
 * tenant is always the run's (trigger). Values are encrypted with the
 * application key (lib/secret-crypto.ts: ENCRYPTION_KEY or the KMS data
 * keys). Without a key nothing is stored — fail closed: the run keeps
 * working with the value, but it can't be revealed afterwards.
 *
 * Nothing here logs, audits or returns a value except revealRunSecret's one
 * answer to its recipient.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptSecret, encryptSecret, isEncrypted } from '@/lib/secret-crypto'
import { isSensitiveName, registerRunSecrets, sensitiveStore } from '@/lib/workflow-secrets'
import { ServiceError, type ServiceContext } from './context'

/* eslint-disable @typescript-eslint/no-explicit-any -- table not in the generated types until db:types */

/** How long a secret can be revealed (and read back by a resuming run). */
export const RUN_SECRET_TTL_MS = 10 * 60 * 1000
/** Largest value kept (characters of JSON). */
export const RUN_SECRET_MAX_CHARS = 16_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TABLE = 'workflow_run_secrets'

const isMissingTable = (error: { message?: string; code?: string } | null | undefined) =>
  !!error && (error.code === '42P01' || error.code === 'PGRST205' || /workflow_run_secrets/.test(error.message ?? '') && /does not exist|schema cache/.test(error.message ?? ''))

export type StoreResult = { stored: true } | { stored: false; reason: 'no_recipient' | 'no_key' | 'too_large' | 'not_migrated' | 'failed' }

/** Keep a sensitive value of a run for its recipient (replaces an earlier value of that name; a fresh expiry). */
export async function storeRunSecret(db: SupabaseClient, input: { tenantId: string; runId: string; name: string; value: unknown; recipientUserId: string | null; now?: Date }): Promise<StoreResult> {
  if (!input.recipientUserId || !UUID_RE.test(input.recipientUserId)) return { stored: false, reason: 'no_recipient' }
  if (!UUID_RE.test(input.runId) || !isSensitiveName(input.name)) return { stored: false, reason: 'failed' }
  const json = JSON.stringify(input.value ?? null)
  if (json.length > RUN_SECRET_MAX_CHARS) return { stored: false, reason: 'too_large' }
  let ciphertext: string
  try { ciphertext = encryptSecret(json) } catch { return { stored: false, reason: 'no_key' } }
  if (!isEncrypted(ciphertext)) return { stored: false, reason: 'no_key' }
  const now = input.now ?? new Date()
  const { error } = await (db.from(TABLE as any) as any).upsert({
    tenant_id: input.tenantId, run_id: input.runId, name: input.name, ciphertext,
    recipient_user_id: input.recipientUserId, created_at: now.toISOString(), expires_at: new Date(now.getTime() + RUN_SECRET_TTL_MS).toISOString(), consumed_at: null,
  }, { onConflict: 'run_id,name' })
  if (error) return { stored: false, reason: isMissingTable(error) ? 'not_migrated' : 'failed' }
  return { stored: true }
}

/**
 * A resuming run: its unexpired, unconsumed secrets back into the in-memory
 * store (and the run's scrub list). Returns the names restored.
 */
export async function loadRunSecrets(db: SupabaseClient, tenantId: string, runId: string, vars: object, now = new Date()): Promise<string[]> {
  if (!UUID_RE.test(runId)) return []
  const { data, error } = await (db.from(TABLE as any) as any).select('name, ciphertext, expires_at, consumed_at')
    .eq('tenant_id', tenantId).eq('run_id', runId).is('consumed_at', null).gt('expires_at', now.toISOString()).limit(50)
  if (error || !Array.isArray(data)) return []
  const names: string[] = []
  const values: unknown[] = []
  for (const row of data as Array<{ name: string; ciphertext: string | null }>) {
    if (!row.ciphertext || !isSensitiveName(row.name)) continue
    try {
      const value = JSON.parse(decryptSecret(row.ciphertext))
      sensitiveStore(vars, true)!.set(row.name, value)
      names.push(row.name)
      values.push(value)
    } catch { /* undecryptable (key rotated away): the variable stays a marker */ }
  }
  registerRunSecrets(runId, values)
  return names
}

/**
 * Reveal a run's secret ONCE to the person who started the run, within its
 * expiry: then it is consumed and its ciphertext wiped. Everyone else, and
 * every later read, gets the same "not available" answer (no hint whether
 * it existed).
 */
export async function revealRunSecret(ctx: ServiceContext, runId: string, name: string, deps: { db?: SupabaseClient; now?: Date } = {}): Promise<{ name: string; value: unknown }> {
  if (ctx.authKind !== 'session' || !ctx.actorId) throw ServiceError.forbidden('Secrets are shown in the app to the person who started the run')
  const gone = () => ServiceError.notFound('This secret isn’t available: it was already shown, it expired, or it isn’t yours')
  if (!UUID_RE.test(String(runId ?? '')) || !isSensitiveName(name)) throw gone()
  const db = deps.db ?? (await import('@/lib/cron-auth')).createServiceClient()
  const now = deps.now ?? new Date()
  const { data: row, error } = await (db.from(TABLE as any) as any).select('id, ciphertext, recipient_user_id, expires_at, consumed_at')
    .eq('tenant_id', ctx.tenantId).eq('run_id', runId).eq('name', name).maybeSingle()
  if (error) throw isMissingTable(error) ? ServiceError.notFound('One-time secrets aren’t set up on this server yet (a database update is pending)') : gone()
  if (!row || !row.ciphertext || row.consumed_at || row.recipient_user_id !== ctx.actorId || new Date(row.expires_at).getTime() <= now.getTime()) throw gone()
  // Consume first, atomically: only one reader can flip consumed_at.
  const { data: taken, error: takeError } = await (db.from(TABLE as any) as any)
    .update({ consumed_at: now.toISOString(), ciphertext: null })
    .eq('id', row.id).eq('tenant_id', ctx.tenantId).eq('recipient_user_id', ctx.actorId).is('consumed_at', null)
    .select('id')
  if (takeError || !Array.isArray(taken) || taken.length !== 1) throw gone()
  let value: unknown
  try { value = JSON.parse(decryptSecret(row.ciphertext)) } catch { throw ServiceError.conflict('The secret could not be decrypted on this server (its encryption key changed)') }
  return { name, value }
}

/** Housekeeping: delete consumed and expired secrets (lib/jobs/cleanup-logs.ts). */
export async function purgeRunSecrets(db: SupabaseClient): Promise<number> {
  const { data, error } = await (db as any).rpc('purge_workflow_run_secrets')
  if (error) return 0
  return Number(data) || 0
}
