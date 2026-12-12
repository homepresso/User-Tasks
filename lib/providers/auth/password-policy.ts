import { AuthError } from './types'

/**
 * THE password policy (pen test DYN-04), enforced in the auth provider layer
 * for every way a password is set: sign-up, beta sign-up / provisioning,
 * reset, change and admin set (Supabase and built-in alike), so no caller
 * can skip it.
 *
 *  - at least PASSWORD_MIN_LENGTH (10) characters, or the instance's
 *    configured minimum when that is higher;
 *  - not all one character class (letters only, digits only, …);
 *  - not a common password (a small denylist, compared case-insensitively
 *    and with trailing digits / punctuation stripped, so "Password123!" is
 *    caught too);
 *  - at most 72 bytes (bcrypt only reads 72; longer is refused rather than
 *    silently truncated).
 */

export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_BYTES = 72

/** Plain-language rule for forms. */
export const PASSWORD_RULE_TEXT = `At least ${PASSWORD_MIN_LENGTH} characters, mixing letters with numbers or symbols. Avoid common passwords.`

const COMMON = new Set([
  'password', 'passw0rd', 'p@ssword', 'p@ssw0rd', 'qwerty', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'abc', 'abcdef', 'abcdefgh',
  'letmein', 'welcome', 'iloveyou', 'admin', 'administrator', 'login', 'monkey', 'dragon', 'football', 'baseball',
  'sunshine', 'princess', 'master', 'shadow', 'superman', 'batman', 'trustno', 'starwars', 'whatever', 'changeme',
  'secret', 'default', 'usertasks', 'qazwsx', 'qwer', 'asdf', 'test', 'testing', 'hello', 'freedom', 'michael',
  'charlie', 'computer', 'internet', 'summer', 'winter', 'spring', 'autumn', 'january', 'company', 'office',
  'pass', 'temp', 'guest', 'root', 'user', 'access', 'mustang', 'jordan', 'hunter', 'ranger', 'soccer', 'hockey',
  '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', 'q1w2e3r4', 'aa123456', 'abc123', 'password1', 'qwerty123', 'iloveu',
])

function classesOf(password: string): number {
  let n = 0
  if (/[a-z]/.test(password)) n++
  if (/[A-Z]/.test(password)) n++
  if (/[0-9]/.test(password)) n++
  if (/[^A-Za-z0-9]/.test(password)) n++
  return n
}

/** True when the password is (a variation of) a common one. */
export function isCommonPassword(password: string): boolean {
  const lower = password.toLowerCase()
  if (COMMON.has(lower)) return true
  const stem = lower.replace(/[^a-z@]+$/g, '').replace(/^[^a-z@]+/g, '')
  if (stem && COMMON.has(stem)) return true
  // One repeated character, or a plain run like 1234567890 / abcdefghij.
  if (/^(.)\1+$/.test(lower)) return true
  const seq = '01234567890123456789abcdefghijklmnopqrstuvwxyz'
  if (lower.length >= 6 && (seq.includes(lower) || seq.split('').reverse().join('').includes(lower))) return true
  return false
}

/** The reason a password is refused, or null. */
export function passwordProblem(password: unknown, minLength = PASSWORD_MIN_LENGTH): string | null {
  const min = Math.max(PASSWORD_MIN_LENGTH, Math.floor(Number(minLength) || 0))
  if (typeof password !== 'string' || password.length < min) return `Password should be at least ${min} characters.`
  if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) return `Password must be at most ${PASSWORD_MAX_BYTES} bytes.`
  if (classesOf(password) < 2) return 'Password should mix letters with numbers or symbols (or upper and lower case).'
  if (isCommonPassword(password)) return 'That password is too common: choose another.'
  return null
}

/** Throws AuthError('weak_password') when the password breaks the policy. */
export function assertPasswordPolicy(password: unknown, minLength = PASSWORD_MIN_LENGTH): void {
  const problem = passwordProblem(password, minLength)
  if (problem) throw new AuthError('weak_password', problem)
}
