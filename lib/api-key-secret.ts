/**
 * API key secrets: generation, hashing and the lookup values stored with them
 * (pen test SC-F1).
 *
 * Keys are `ut_` + 64 hex characters (256 random bits). Like OAuth tokens
 * (lib/oauth/tokens) and inbound webhook secrets (lib/webhook-secret), a
 * SHA-256 at rest is enough: full entropy cannot be brute-forced whatever the
 * hash speed, while bcrypt on every request (~90 ms of blocking CPU) let ~13
 * requests a second with a wrong secret stall a server instance.
 *
 * Stored per key:
 *  - key_sha256  hex SHA-256 of the full key: the lookup (unique index,
 *                migration 20270218100000). No bcrypt on the request path.
 *  - key_prefix  display only for new keys (12 characters). Legacy keys
 *                (no key_sha256 yet) are still found by their 8-character
 *                prefix, bcrypt-verified once and upgraded (lib/api-auth).
 *  - key_hash    bcrypt, still written so a rollback to a release without
 *                key_sha256 can verify (that release looks keys up by the
 *                first 8 characters: shorten key_prefix to 8 to roll back).
 */

import bcrypt from 'bcryptjs'
import { createHash, randomBytes } from 'crypto'

export const API_KEY_PREFIX = 'ut_'
/** Display prefix stored for new keys (`ut_` + 9 hex). */
export const API_KEY_DISPLAY_PREFIX_LENGTH = 12
/** Lookup prefix of legacy keys (`ut_` + 5 hex), the only length they were stored with. */
export const LEGACY_KEY_PREFIX_LENGTH = 8
/** Presented credentials outside these bounds are rejected before any lookup. */
export const API_KEY_MIN_LENGTH = 16
export const API_KEY_MAX_LENGTH = 512

/** Hex SHA-256 of the full key (the same value as the credential-cache key). */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

/** The prefix a legacy (pre-SHA-256) key row was stored under. */
export function legacyKeyPrefix(key: string): string {
  return key.slice(0, LEGACY_KEY_PREFIX_LENGTH)
}

export function plausibleApiKey(key: string): boolean {
  return key.length >= API_KEY_MIN_LENGTH && key.length <= API_KEY_MAX_LENGTH && !/\s/.test(key)
}

export interface NewApiKey {
  /** The plaintext key: returned once to the creator, never stored. */
  key: string
  key_prefix: string
  key_sha256: string
  key_hash: string
}

/** A new key and the values to store for it. */
export async function generateApiKey(): Promise<NewApiKey> {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString('hex')}`
  return {
    key,
    key_prefix: key.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH),
    key_sha256: hashApiKey(key),
    key_hash: await bcrypt.hash(key, 10),
  }
}

/** Database error meaning the key_sha256 column (migration 20270218100000) isn't there yet. */
export function isMissingSha256Column(error: { message?: string; code?: string } | null | undefined): boolean {
  if (!error) return false
  return /key_sha256/.test(String(error.message ?? '')) && (error.code === '42703' || error.code === 'PGRST204' || /does not exist|could not find|schema cache/i.test(String(error.message ?? '')))
}
