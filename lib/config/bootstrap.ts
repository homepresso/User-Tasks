import {
  BootstrapConfigSchema,
  ConfigError,
  PROVIDER_AREAS,
  PROVIDER_ENV,
  ProviderOverridesSchema,
  type BootstrapConfig,
  type ProviderOverrides,
} from './schema'

/**
 * Bootstrap config: environment variables only, read on every call.
 *
 * Lookups go through `readEnv(name)` (a dynamic key) on purpose: Next.js
 * inlines literal `process.env.NEXT_PUBLIC_*` reads at build time, which
 * would freeze the Supabase URL/keys into the bundle. Dynamic reads see the
 * runtime environment, so one Docker image works for any project.
 *
 * Not cached: parsing a handful of strings is cheap, and tests (and the
 * DB-backed suites) set process.env at runtime and expect the next call to
 * see it — exactly as the ad-hoc process.env reads this replaces did.
 *
 * Unprefixed runtime names win; the NEXT_PUBLIC_* names stay supported so
 * existing deployments (Vercel, older .env files) keep working unchanged.
 */

export function readEnv(name: string): string | undefined {
  return process.env[name]
}

/**
 * First variable that is set and non-empty, trimmed: URLs and keys never
 * contain whitespace, and a value pasted into a hosting dashboard with a
 * trailing newline (production's anon key had one) broke the Realtime
 * websocket ("apikey=…%0A", HTTP Authentication failed).
 */
function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = readEnv(name)?.trim()
    if (value) return value
  }
  return undefined
}

/** '1' / 'true' / 'on' / 'yes' → true, '0' / 'false' / 'off' / 'no' → false, anything else (or unset) → undefined. */
function onOff(value: string | undefined): boolean | undefined {
  const text = value?.toLowerCase()
  if (text && ['1', 'true', 'on', 'yes'].includes(text)) return true
  if (text && ['0', 'false', 'off', 'no'].includes(text)) return false
  return undefined
}

export function getBootstrapConfig(): BootstrapConfig {
  return BootstrapConfigSchema.parse({
    databaseUrl: firstEnv('DATABASE_URL'),
    supabase: {
      url: firstEnv('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'),
      anonKey: firstEnv('SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'),
      serviceRoleKey: firstEnv('SUPABASE_SERVICE_ROLE_KEY'),
    },
    jwtSecret: firstEnv('SUPABASE_JWT_SECRET'),
    encryptionKey: firstEnv('ENCRYPTION_KEY'),
    appUrl: firstEnv('APP_URL', 'NEXT_PUBLIC_APP_URL'),
    deploymentMode: readEnv('DEPLOYMENT_MODE')?.trim().toLowerCase() === 'cloud' ? 'cloud' : 'self_hosted',
    processorSecret: readEnv('WORKFLOW_PROCESSOR_SECRET')?.trim() ?? readEnv('CRON_SECRET')?.trim(),
    cronSecret: readEnv('CRON_SECRET')?.trim(),
    ssoMicrosoft: firstEnv('SSO_MICROSOFT', 'NEXT_PUBLIC_SSO_MICROSOFT') === '1',
    ssoGoogle: firstEnv('SSO_GOOGLE', 'NEXT_PUBLIC_SSO_GOOGLE') === '1',
    authMagicLink: onOff(firstEnv('AUTH_MAGIC_LINK')),
  })
}

/** Provider ids set in the environment. Throws ConfigError on an unknown id. */
export function getEnvProviderOverrides(): ProviderOverrides {
  const raw = Object.fromEntries(
    PROVIDER_AREAS.map((area) => [area, readEnv(PROVIDER_ENV[area])?.trim().toLowerCase() || undefined]),
  )
  const parsed = ProviderOverridesSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const area = String(issue?.path[0] ?? '')
    throw new ConfigError(`${PROVIDER_ENV[area as keyof typeof PROVIDER_ENV] ?? area}: unknown provider "${raw[area]}"`)
  }
  return parsed.data
}

// ── Typed getters for the values call sites used to read ad hoc ──────────────

export function supabaseUrl(): string | undefined {
  return getBootstrapConfig().supabase.url
}

export function supabaseAnonKey(): string | undefined {
  return getBootstrapConfig().supabase.anonKey
}

export function supabaseServiceRoleKey(): string | undefined {
  return getBootstrapConfig().supabase.serviceRoleKey
}

/** Direct Postgres connection string (DATABASE_URL). */
export function databaseUrl(): string | undefined {
  return getBootstrapConfig().databaseUrl
}

/** Supabase JWT secret (SUPABASE_JWT_SECRET), when configured. */
export function supabaseJwtSecret(): string | undefined {
  return getBootstrapConfig().jwtSecret
}

/** Configured public origin exactly as set (may be undefined or untrimmed). */
export function configuredAppUrl(): string | undefined {
  return getBootstrapConfig().appUrl
}

/** Configured origin, or the local default every internal kick used before. */
export function appUrlOrLocalhost(): string {
  return configuredAppUrl() || 'http://localhost:3000'
}

/**
 * Origin the server uses to call itself (queue / deletion / user-job kicks):
 * INTERNAL_APP_URL when set, else the public app URL. In Docker the public
 * URL is the host's address (http://localhost:59610, or an HTTPS name behind
 * a proxy) and often doesn't reach the container from inside it, so every
 * kick failed silently and queued work waited for the next worker tick (up
 * to a minute); docker-compose.yml sets INTERNAL_APP_URL=http://app:3000.
 */
export function internalAppUrl(): string {
  const internal = process.env.INTERNAL_APP_URL?.trim().replace(/\/+$/, '')
  return internal || appUrlOrLocalhost()
}

/** Shared secret for internal service endpoints (WORKFLOW_PROCESSOR_SECRET ?? CRON_SECRET). */
export function processorSecret(): string | undefined {
  return getBootstrapConfig().processorSecret
}
