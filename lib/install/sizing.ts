/**
 * Host sizing for the Docker Compose stack (docker-compose.yml → memory
 * sizing): how much memory each container and Node process may use, and how
 * much work the web app runs at once.
 *
 *   standard  Docker has 6 GB or more: the compose defaults (nothing to write).
 *   small     Docker has less (an 8 GB Windows PC whose WSL 2 VM gets 4–5 GB,
 *             a 4 GB Linux VM, a Raspberry Pi): lower caps, 2 workflow jobs
 *             at a time, a smaller database pool and Postgres buffers.
 *   large     Docker has 14 GB or more (a 16 GB+ server): bigger heaps, 10
 *             workflow jobs at a time, a bigger pool, Postgres buffers ~2 GB.
 *
 * The installers measure Docker's memory (`docker info --format
 * '{{.MemTotal}}'`) and pass the size in the install profile
 * (`"sizing": { "host": "small" }`, or `--set sizing.host=small`);
 * profileToConfig writes SMALL_HOST_ENV into .env. Pure: no node: imports.
 */

export const HOST_SIZES = ['standard', 'small', 'large'] as const
export type HostSize = (typeof HOST_SIZES)[number]

/** Below this much memory available to Docker, the small-host values are used. */
export const SMALL_HOST_BELOW_BYTES = 6 * 1024 ** 3

/** From this much memory available to Docker, the large-host values are used. */
export const LARGE_HOST_FROM_BYTES = 14 * 1024 ** 3

/** The size for the memory Docker reports (bytes); unknown (0 / NaN) → standard. */
export function hostSizeFor(dockerMemTotalBytes: number): HostSize {
  if (!Number.isFinite(dockerMemTotalBytes) || dockerMemTotalBytes <= 0) return 'standard'
  if (dockerMemTotalBytes < SMALL_HOST_BELOW_BYTES) return 'small'
  return dockerMemTotalBytes >= LARGE_HOST_FROM_BYTES ? 'large' : 'standard'
}

/**
 * Small host: every container together stays under ~2.8 GB.
 * (Standard, the compose defaults: app 1536m / heap 768, worker 768m / heap
 * 512, Postgres 1g with 256MB buffers and 60 connections, MinIO 512m, Valkey
 * 192m, Mailpit 128m, WORKFLOW_CONCURRENCY 5, DATABASE_POOL_MAX 10.)
 */
export const SMALL_HOST_ENV: Readonly<Record<string, string>> = {
  // Workflow jobs the web app runs at once, and its database connections.
  WORKFLOW_CONCURRENCY: '2',
  DATABASE_POOL_MAX: '5',
  // Node heaps (MB) and container caps.
  APP_HEAP_MB: '512',
  APP_MEM_LIMIT: '1024m',
  WORKER_HEAP_MB: '320',
  WORKER_MEM_LIMIT: '512m',
  // PostgreSQL (the `postgres` container).
  POSTGRES_SHARED_BUFFERS: '128MB',
  POSTGRES_EFFECTIVE_CACHE_SIZE: '384MB',
  POSTGRES_WORK_MEM: '4MB',
  POSTGRES_MAINTENANCE_WORK_MEM: '32MB',
  POSTGRES_MAX_CONNECTIONS: '40',
  POSTGRES_MAX_WAL_SIZE: '512MB',
  POSTGRES_MEM_LIMIT: '640m',
  MINIO_MEM_LIMIT: '384m',
  VALKEY_MEM_LIMIT: '160m',
  MAILPIT_MEM_LIMIT: '96m',
}

/**
 * Large host: every container together stays under ~9.5 GB, leaving the rest
 * to the operating system's file cache (which Postgres relies on).
 */
export const LARGE_HOST_ENV: Readonly<Record<string, string>> = {
  WORKFLOW_CONCURRENCY: '10',
  DATABASE_POOL_MAX: '20',
  APP_HEAP_MB: '2048',
  APP_MEM_LIMIT: '3072m',
  WORKER_HEAP_MB: '768',
  WORKER_MEM_LIMIT: '1024m',
  POSTGRES_SHARED_BUFFERS: '2GB',
  POSTGRES_EFFECTIVE_CACHE_SIZE: '6GB',
  POSTGRES_WORK_MEM: '16MB',
  POSTGRES_MAINTENANCE_WORK_MEM: '256MB',
  POSTGRES_MAX_CONNECTIONS: '120',
  POSTGRES_MAX_WAL_SIZE: '4GB',
  POSTGRES_MEM_LIMIT: '4g',
  MINIO_MEM_LIMIT: '1g',
  VALKEY_MEM_LIMIT: '320m',
  MAILPIT_MEM_LIMIT: '128m',
}

/** Environment for a host size (standard: none — the compose defaults apply). */
export function sizingEnv(size: HostSize): Record<string, string> {
  if (size === 'small') return { ...SMALL_HOST_ENV }
  if (size === 'large') return { ...LARGE_HOST_ENV }
  return {}
}

/** deploy/compose/small-host.env as written (kept in step by __tests__/install-sizing.test.ts). */
export function smallHostEnvFile(): string {
  const lines = [
    '# Small host (Docker has under 6 GB): lower memory caps for docker-compose.yml.',
    '# The installers write these into .env when `docker info` reports under 6 GB',
    '# (lib/install/sizing.ts; docs/deployment-profiles.md → Sizing). By hand: append',
    '# this file to .env, then `docker compose --profile standalone up -d`.',
    ...Object.entries(SMALL_HOST_ENV).map(([k, v]) => `${k}=${v}`),
  ]
  return `${lines.join('\n')}\n`
}

/** deploy/compose/large-host.env as written (kept in step by __tests__/install-sizing.test.ts). */
export function largeHostEnvFile(): string {
  const lines = [
    '# Large host (Docker has 14 GB or more): bigger heaps, pool and Postgres buffers for docker-compose.yml.',
    '# The installers write these into .env when `docker info` reports 14 GB or more',
    '# (lib/install/sizing.ts; docs/self-hosting/scaling.md). By hand: append this',
    '# file to .env, then `docker compose --profile standalone up -d`.',
    ...Object.entries(LARGE_HOST_ENV).map(([k, v]) => `${k}=${v}`),
  ]
  return `${lines.join('\n')}\n`
}
