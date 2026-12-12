/**
 * Storage buckets the app uses, and the rules for object keys.
 *
 * Public buckets (`task-files`, `logos`, `brand-fonts`) hold brand and
 * display assets: anyone with the URL can fetch the object, exactly as with
 * Supabase public URLs. Private buckets are served by the /files route
 * (session + tenant membership, or an app-signed URL) or by their own
 * authorised routes.
 *
 * Confidential workspace files — data-table file cells (`data-tables/<table>/…`),
 * agent knowledge (`agent-knowledge/<tenant>/…`) and workflow files
 * (`workflow-files/<tenant>/…`) — are written to the private
 * `task-files-private` bucket under the same keys (pen test 2026-12-09, F-1
 * follow-up). Objects stored at those keys in the public `task-files` bucket
 * before that stay where they are until the copy job
 * (scripts/copy-confidential-task-files.ts) moves them; every reference to
 * one resolves to the authorised /files/task-files-private/<key> route, which
 * reads the private copy, else the legacy one.
 */

export interface BucketPolicy {
  /** Readable without a session (served with public cache headers). */
  public: boolean
  /**
   * Tenant that owns an object, from its key. Private buckets only serve
   * objects whose tenant the caller belongs to; null = nobody (deny).
   */
  tenantFromKey?: (key: string) => string | null
  /** Short-lived objects an instance migration does not copy (job results). */
  transient?: boolean
  /** Never served by /files, even with a signed URL (served by its own authorised route). */
  unserved?: boolean
  /**
   * Data table that owns an object, from its key (data-table files): the
   * /files route and server reads look the table's tenant up.
   */
  tableFromKey?: (key: string) => string | null
  /** Keys of this (public) bucket that are confidential: served and read as CONFIDENTIAL_FILES_BUCKET objects. */
  confidentialKey?: (key: string) => boolean
  /** Bucket still holding objects written before this one existed (same keys): read when the object is missing here. */
  legacyBucket?: string
}

const firstSegment = (key: string) => key.split('/')[0] || null
const secondSegment = (key: string) => key.split('/')[1] || null

/** The private bucket for confidential workspace files (see the header). */
export const CONFIDENTIAL_FILES_BUCKET = 'task-files-private'
/** The public bucket those files were written to before. */
export const LEGACY_TASK_FILES_BUCKET = 'task-files'

/** Key prefixes of confidential workspace files (in either bucket). */
export const CONFIDENTIAL_KEY_PREFIXES = ['agent-knowledge/', 'workflow-files/', 'data-tables/'] as const

export function isConfidentialFileKey(key: string): boolean {
  return CONFIDENTIAL_KEY_PREFIXES.some((prefix) => key.startsWith(prefix) && key.length > prefix.length)
}

/** Tenant of a confidential key whose second segment is the tenant (agent knowledge, workflow files). */
function confidentialTenantFromKey(key: string): string | null {
  return key.startsWith('agent-knowledge/') || key.startsWith('workflow-files/') ? secondSegment(key) : null
}

function confidentialTableFromKey(key: string): string | null {
  return key.startsWith('data-tables/') ? secondSegment(key) : null
}

export const STORAGE_BUCKETS = {
  /**
   * Public display assets: integration / reference icons, form header and
   * form images, app icons. Confidential keys written here before
   * task-files-private existed (CONFIDENTIAL_KEY_PREFIXES) are never served
   * as public objects: they resolve to task-files-private.
   */
  'task-files': {
    public: true,
    tenantFromKey: confidentialTenantFromKey,
    tableFromKey: confidentialTableFromKey,
    confidentialKey: isConfidentialFileKey,
  },
  /**
   * Confidential workspace files (data-table files, agent knowledge, workflow
   * files; same keys as they had in task-files). Private: /files serves an
   * object to members of its tenant (from the key, or the data table's
   * tenant) or with an app-signed URL; it falls back to the legacy public copy.
   */
  [CONFIDENTIAL_FILES_BUCKET]: {
    public: false,
    tenantFromKey: confidentialTenantFromKey,
    tableFromKey: confidentialTableFromKey,
    legacyBucket: LEGACY_TASK_FILES_BUCKET,
  },
  /** Workspace logos and favicons (`<tenant>/<variant>.<ext>`). */
  logos: { public: true, tenantFromKey: firstSegment },
  /** Uploaded theme fonts (`<tenant>/<family>-<hash>.woff2`). */
  'brand-fonts': { public: true, tenantFromKey: firstSegment },
  /**
   * Background job inputs and results (`<tenant>/<job>/…`, lib/user-jobs/store.ts).
   * Private and never served by /files (no owner from the key): job results
   * belong to one user, so only the job download routes serve them.
   */
  'job-results': { public: false, tenantFromKey: () => null, transient: true },
  /**
   * Form attachments (`<tenant>/<context>-<id>/<uuid>/<name>`, lib/services/form-files.ts).
   * Private and never served by /files: /attachments/<id> authorises every
   * download (task / submission access) and streams the object itself.
   */
  'form-files': { public: false, tenantFromKey: () => null, unserved: true },
} as const satisfies Record<string, BucketPolicy>

/**
 * Where a (bucket, key) object is served and read from: confidential keys of
 * task-files belong to CONFIDENTIAL_FILES_BUCKET; everything else is itself.
 */
export function canonicalStorageObject(bucket: string, key: string): { bucket: string; key: string } {
  const policy = bucketPolicy(bucket)
  if (policy?.confidentialKey?.(key)) return { bucket: CONFIDENTIAL_FILES_BUCKET, key }
  return { bucket, key }
}

export type StorageBucket = keyof typeof STORAGE_BUCKETS
export const STORAGE_BUCKET_NAMES = Object.keys(STORAGE_BUCKETS) as StorageBucket[]

export function isKnownBucket(name: unknown): name is StorageBucket {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(STORAGE_BUCKETS, name)
}

export function bucketPolicy(name: string): BucketPolicy | null {
  return isKnownBucket(name) ? STORAGE_BUCKETS[name] : null
}

/** Bucket names providers accept (also physical names after mapping). */
export const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,62}$/

export const MAX_KEY_LENGTH = 1024

/**
 * Object keys: `/`-separated segments, none empty, `.` or `..`, no
 * backslashes or control characters, at most 1024 characters. Every provider
 * checks this before touching storage (the local provider also confines the
 * resolved path to its root).
 */
export function isSafeStorageKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) return false
  if (/[\\\u0000-\u001f\u007f]/.test(key)) return false
  return key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

export class StorageKeyError extends Error {
  constructor(message = 'Invalid storage key') {
    super(message)
    this.name = 'StorageKeyError'
  }
}

export function assertSafeKey(key: string): void {
  if (!isSafeStorageKey(key)) throw new StorageKeyError(`Invalid storage key: ${JSON.stringify(String(key).slice(0, 80))}`)
}

export function assertBucketName(bucket: string): void {
  if (!BUCKET_NAME_RE.test(bucket) || bucket.includes('..')) throw new StorageKeyError(`Invalid bucket name: ${JSON.stringify(bucket)}`)
}
