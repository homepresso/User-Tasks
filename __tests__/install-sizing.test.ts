/**
 * Docker Compose memory sizing (lib/install/sizing.ts, docker-compose.yml):
 * the small-host values the installers write when Docker has under 6 GB,
 * through the install profile; the shipped env file and the compose file stay
 * in step with them.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { hostSizeFor, LARGE_HOST_ENV, largeHostEnvFile, SMALL_HOST_ENV, sizingEnv, smallHostEnvFile } from '@/lib/install/sizing'
import { flagsLayer, mergeProfileLayers, presetProfile, profileToConfig, validateProfile, type Profile } from '@/lib/install/profile'

const ROOT = path.resolve(__dirname, '..')
const GB = 1024 ** 3

function valid(input: unknown): Profile {
  const result = validateProfile(input)
  if (!result.ok) throw new Error(JSON.stringify(result.errors))
  return result.profile
}
const server = (extra: Record<string, unknown> = {}) => mergeProfileLayers(presetProfile('server'), { app: { url: 'https://tasks.example.com', encryptionKey: 'a'.repeat(64) } }, extra)

describe('host size', () => {
  it('is small below 6 GB of Docker memory, large from 14 GB, standard otherwise or when unknown', () => {
    expect(hostSizeFor(3.8 * GB)).toBe('small')
    expect(hostSizeFor(5.9 * GB)).toBe('small')
    expect(hostSizeFor(6 * GB)).toBe('standard')
    expect(hostSizeFor(13.9 * GB)).toBe('standard')
    expect(hostSizeFor(14 * GB)).toBe('large')
    expect(hostSizeFor(64 * GB)).toBe('large')
    expect(hostSizeFor(0)).toBe('standard')
    expect(hostSizeFor(Number.NaN)).toBe('standard')
  })

  it('small: 2 workflow jobs at a time, a 5-connection pool, lower caps; standard writes nothing', () => {
    expect(sizingEnv('small')).toMatchObject({ WORKFLOW_CONCURRENCY: '2', DATABASE_POOL_MAX: '5', APP_HEAP_MB: '512' })
    expect(sizingEnv('standard')).toEqual({})
  })

  it('large: 10 workflow jobs at a time, a 20-connection pool, Postgres buffers 2 GB', () => {
    expect(sizingEnv('large')).toMatchObject({ WORKFLOW_CONCURRENCY: '10', DATABASE_POOL_MAX: '20', POSTGRES_SHARED_BUFFERS: '2GB' })
  })

  it('deploy/compose/small-host.env and large-host.env are up to date', () => {
    expect(readFileSync(path.join(ROOT, 'deploy/compose/small-host.env'), 'utf8')).toBe(smallHostEnvFile())
    expect(readFileSync(path.join(ROOT, 'deploy/compose/large-host.env'), 'utf8')).toBe(largeHostEnvFile())
  })
})

describe('install profile: sizing', () => {
  it('sizing.host=small writes the small-host environment', () => {
    const { env, notes } = profileToConfig(valid(server({ sizing: { host: 'small' } })))
    for (const [k, v] of Object.entries(SMALL_HOST_ENV)) expect(env[k], k).toBe(v)
    expect(notes.join(' ')).toMatch(/Small host/)
  })

  it('sizing.host=large writes the large-host environment', () => {
    const { env, notes } = profileToConfig(valid(server({ sizing: { host: 'large' } })))
    for (const [k, v] of Object.entries(LARGE_HOST_ENV)) expect(env[k], k).toBe(v)
    expect(notes.join(' ')).toMatch(/Large host/)
  })

  it('standard (or no sizing) leaves the compose defaults', () => {
    for (const extra of [{}, { sizing: { host: 'standard' } }]) {
      const { env } = profileToConfig(valid(server(extra)))
      expect(env.WORKFLOW_CONCURRENCY).toBeUndefined()
      expect(env.APP_HEAP_MB).toBeUndefined()
    }
  })

  it('--set sizing.host=small (installer flag) and unknown sizes are refused', () => {
    expect(flagsLayer({ 'sizing.host': 'Small' })).toEqual({ sizing: { host: 'small' } })
    expect(validateProfile(server({ sizing: { host: 'tiny' } })).ok).toBe(false)
  })
})

describe('docker-compose.yml memory sizing', () => {
  const text = readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')
  const compose = parse(text, { merge: true }) as any

  it('caps every long-running standalone container and both Node heaps, overridable from .env', () => {
    expect(compose.services.app.mem_limit).toBe('${APP_MEM_LIMIT:-1536m}')
    expect(compose.services.app.environment.NODE_OPTIONS).toBe('--max-old-space-size=${APP_HEAP_MB:-768} ${NODE_EXTRA_OPTIONS:-}')
    expect(compose.services.worker.environment.NODE_OPTIONS).toBe('--max-old-space-size=${WORKER_HEAP_MB:-512} ${NODE_EXTRA_OPTIONS:-}')
    for (const name of ['app', 'worker', 'postgres', 'minio', 'valkey', 'mailpit']) {
      expect(compose.services[name].mem_limit, name).toMatch(/^\$\{[A-Z_]+_MEM_LIMIT:-\d+[mg]\}$/)
      expect(compose.services[name].restart, name).toBe('unless-stopped')
    }
    // The per-service environment replaces the shared one: the kick address must stay.
    expect(compose.services.app.environment.INTERNAL_APP_URL).toBe('${INTERNAL_APP_URL:-http://app:3000}')
    expect(compose.services.worker.environment.INTERNAL_APP_URL).toBe('${INTERNAL_APP_URL:-http://app:3000}')
  })

  it('PostgreSQL runs with sized settings', () => {
    const args: string[] = compose.services.postgres.command
    expect(args[0]).toBe('postgres')
    for (const setting of ['shared_buffers=${POSTGRES_SHARED_BUFFERS:-256MB}', 'work_mem=${POSTGRES_WORK_MEM:-8MB}', 'max_connections=${POSTGRES_MAX_CONNECTIONS:-60}', 'wal_compression=on']) {
      expect(args).toContain(setting)
    }
  })

  it('every small-host variable is one docker-compose.yml or the app reads', () => {
    const appVars = new Set(['WORKFLOW_CONCURRENCY', 'DATABASE_POOL_MAX'])
    for (const key of [...Object.keys(SMALL_HOST_ENV), ...Object.keys(LARGE_HOST_ENV)]) {
      if (appVars.has(key)) continue
      expect(text.includes(`\${${key}:-`), key).toBe(true)
    }
  })
})
