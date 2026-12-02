/**
 * Host sizing for the Docker Compose stack (docker-compose.yml → memory
 * sizing): how much memory each container and Node process may use, and how
 * much work the web app runs at once.
 *
 *   standard  Docker has 6 GB or more: the compose defaults (nothing to write).
 *   small     Docker has less (an 8 GB Windows PC whose WSL 2 VM gets 4–5 GB,
 *             a 4 GB Linux VM, a Raspberry Pi): lower caps, 2 workflow jobs
 *             at a time, a smaller database pool and Postgres buffers.
 *
 * The installers measure Docker's memory (`docker info --format
 * '{{.MemTotal}}'`) and pass the size in the install profile
 * (`"sizing": { "host": "small" }`, or `--set sizing.host=small`);
 * profileToConfig writes SMALL_HOST_ENV into .env. Pure: no node: imports.
 */

export const HOST_SIZES = ['standard', 'small'] as const
export type HostSize = (typeof HOST_SIZES)[number]

/** Below this much memory available to Docker, the small-host values are used. */
export const SMALL_HOST_BELOW_BYTES = 6 * 1024 ** 3

/** The size for the memory Docker reports (bytes); unknown (0 / NaN) → standard. */
export function hostSizeFor(dockerMemTotalBytes: number): HostSize {
  return Number.isFinite(dockerMemTotalBytes) && dockerMemTotalBytes > 0 && dockerMemTotalBytes < SMALL_HOST_BELOW_BYTES ? 'small' : 'standard'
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

/** Environment for a host size (standard: none — the compose defaults apply). */
export function sizingEnv(size: HostSize): Record<string, string> {
  return size === 'small' ? { ...SMALL_HOST_ENV } : {}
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
