import path from 'node:path'
import { parseArgs } from 'node:util'
import type pg from 'pg'
import { PROVIDER_AREAS, type ProviderArea } from '@/lib/config/schema'
import { resolveInstanceConfig } from '@/lib/config'
import { AREA_LABELS, areaName, catalogueBadges, catalogueEntry, filterCatalogue, isDefaultProvider, parseArea } from '@/lib/admin/catalogue'
import { API_NOTE, doctorApi, runDoctor, type DoctorReport, type RpcClient } from '@/lib/admin/doctor'
import { INSTANCE_ADMINS_SETTING, parseAdminEmails } from '@/lib/admin/instance-admins'
import { ALLOW_UI_SWITCHING_SETTING, switchingGate } from '@/lib/admin/switch-runtime'
import { checkBootstrapInput, ensureStorageBuckets, runBootstrap } from './bootstrap'
import { runSetupCode } from './setup-code'
import { runFonts } from './fonts-cli'
import { EGRESS_ACTIONS, runEgressCommand, type EgressAction } from './egress-cli'
import { EMBED_ACTIONS, runEmbedCommand, type EmbedAction } from './embed-cli'
import { licenceStatusLine, runEntitlements, runLicence, sqlLicenceStore, type EntitlementsAction, type LicenceAction } from './licence-cli'
import { loadLocalEnv, missingEnvMessage, missingProviderEnv } from './local-env'
import { loadMigrations } from './db/migrations'
import { computeStatus, describeTarget, migrate, readApplied, repair } from './db/runner'
import { connect, decodeSettings, defaultActor, encodeSetting, loadInstanceConfig, notifyConfigChanged, readSettingRows, upsertSettingRow } from './instance'
import { loadCliKeyring } from './kms'
import { runKms } from './kms-cli'
import { ROLLUPS_ACTIONS, rpcRollupCall, runRollupsCommand, sqlRollupCall, type RollupsAction } from './rollups-cli'
import { housekeepingSummary, resolveHousekeepingOption, runHousekeepingCommand, type HousekeepingAction } from './housekeeping-cli'
import { LIMITS_ACTIONS, runLimitsCommand, type LimitsAction } from './limits-cli'
import { housekeepingFindings, rpcHousekeeping, sqlHousekeeping } from '@/lib/admin/housekeeping'
import type { InstanceConfig } from '@/lib/config'
import { hasSwitchLog, listRecords } from '@/lib/admin/switch/log'
import { serviceSqlClient, type ServiceApiClient } from '@/lib/admin/ops/service-sql'
import type { SqlClient } from '@/lib/admin/ops/instance-db'
import { setUiSwitching } from '@/lib/admin/switch/ui-lock'

/**
 * usertasks-admin — server-side administration, run where the app runs
 * (same environment: DATABASE_URL, provider variables, ENCRYPTION_KEY).
 * status and doctor also run without DATABASE_URL on the Supabase provider,
 * through its API with SUPABASE_SERVICE_ROLE_KEY (see supabaseApi below), and
 * so do config-only switches and settings rollbacks, history, instance-admins
 * and ui-switching (withStore: the same engine over the service-role API).
 * `run(argv, io)` returns the exit code (0 ok, 1 failed, 2 usage / refused).
 */

export const VERSION = '0.1.0'

export const USAGE = `usertasks-admin ${VERSION}

Usage:
  usertasks-admin status [--json]
  usertasks-admin providers list [--area <area>] [--on-prem] [--aws] [--azure] [--gcp] [--json]
  usertasks-admin doctor [--area <a,b>] [--read-only] [--email-to <address>] [--json]
  usertasks-admin switch <area> --to <provider> …        (Infrastructure add-on: move a service to another provider)
  usertasks-admin kms status [--json]
  usertasks-admin kms rotate [--activate-in <seconds>] [--yes]
  usertasks-admin kms rewrap [--batch <n>] [--restart] [--dry-run] [--yes]
  usertasks-admin kms rewrap-keys [--force] [--dry-run] [--yes]
  usertasks-admin kms prune [--dry-run] [--yes]
  usertasks-admin rollback <switch-id> …                  (Infrastructure add-on: undo a switch or settings change)
  usertasks-admin history [--limit <n>] [--json]
  usertasks-admin instance-admins list | add <email>... | remove <email>...
  usertasks-admin ui-switching status | on | off   (cloud edition: allow provider changes from Settings → Infrastructure)
  usertasks-admin egress show [--json]                     (connectors: private-network allowlist and plain-http hosts, self-hosted)
  usertasks-admin egress allow-private <host|*.domain|CIDR>... | remove-private <entry>... | --all
  usertasks-admin egress allow-http <host|*.domain|CIDR>...    | remove-http <entry>... | --all
  usertasks-admin embed show [--json]                      (trusted embedding: sites that may frame /embed/ pages)
  usertasks-admin embed allow <origin>... | remove <origin>... | --all
  usertasks-admin housekeeping show [--json]
  usertasks-admin housekeeping set <setting> <value|default>
      enabled true|false · interval_minutes 15|30|60|…|1440 · cron_history_hours 1–2160 (or 12h, 1d)
      http_response_minutes 5–10080 (or 30m, 1h)
  usertasks-admin housekeeping run [--dry-run] [--json]
  usertasks-admin limits list [--category <c>] [--tenant <workspace id>] [--changed] [--json]   (instance limits)
  usertasks-admin limits get <key> [--tenant <workspace id>] [--json]
  usertasks-admin limits set <key> <value> [--tenant <workspace id>] [--reason <text>]
  usertasks-admin limits reset <key> [--tenant <workspace id>] [--reason <text>]
  usertasks-admin rollups status [--json]                  (report rollups: coverage, backfill, queued rebuilds)
  usertasks-admin rollups backfill [--tenant <workspace id>] [--max-seconds <n>]   (resumable)
  usertasks-admin rollups rebuild --tenant <workspace id> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]
  usertasks-admin rollups reconcile [--tenant <workspace id>]
  usertasks-admin bootstrap --email <email> --password <password> --org <name> [--name <full name>]
                            [--api-key <key name>] [--if-missing]
  usertasks-admin setup-code [status]   (first-run /setup code: print a new one, or show whether setup is needed)
  usertasks-admin storage init
  usertasks-admin fonts status [--json]                    (self-hosted Google Fonts: remote fetching, families stored)
  usertasks-admin fonts seed <family>... [--featured] [--dir <folder>]   (fetch into storage, or a folder for air-gapped)
  usertasks-admin fonts import <folder>                    (load a seeded folder; no internet needed)
  usertasks-admin licence status [--json]                  (installed licences, expiry, limits; warnings)
  usertasks-admin licence install <file>                   (install or replace a licence; signature and binding checked)
  usertasks-admin licence remove <licence-id> | --all
  usertasks-admin licence request [--out <file>] [--json]  (offline activation request: instance id, hostnames)
  usertasks-admin licence export --ext <extension>          (the installed licence for an extension, as a .licence file on stdout)
  usertasks-admin entitlements list [--tenant <workspace id>] [--ext <extension>] [--json]
  usertasks-admin entitlements grant --tenant <workspace id> --ext <extension> [--until <ISO date>]
                                     [--features a,b] [--limits sharepoint.farms=2,…]
  usertasks-admin entitlements revoke --tenant <workspace id> --ext <extension>
  usertasks-admin install presets | profile validate|check|write|apply …   (install profile: see install --help)
  usertasks-admin db migrate [--dry-run] [--include-all] [--owner <role>] [--dir <path>]
  usertasks-admin db status [--dir <path>]
  usertasks-admin db repair --status applied|reverted <version>... [--dir <path>]
  usertasks-admin ext status [--ext <id>]                 (extensions compiled into this build and their migrations)
  usertasks-admin ext migrate [--ext <id>] [--dry-run]    (apply extension migrations: ext_<id>__* tables, linted)

Areas: database, auth, storage, realtime, scheduler, email, secrets, cache, kms.
Global: --db-url <url> (default MIGRATION_DATABASE_URL, then DATABASE_URL), --actor <name>.
switch and rollback come with the Infrastructure add-on (a paid extension, licensed per deployment): with it in this
build and licensed, \`usertasks-admin switch --help\` shows their options. Without it the current providers keep running.
bootstrap and setup-code also read .env.local and .env from the current folder (variables already set win).`

export interface CliIO {
  out: (line: string) => void
  err: (line: string) => void
  env: NodeJS.ProcessEnv
}

export const defaultIO: CliIO = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  env: process.env,
}

const OPTIONS = {
  from: { type: 'string' },
  'max-seconds': { type: 'string' },
  'dry-run': { type: 'boolean' },
  'include-all': { type: 'boolean' },
  owner: { type: 'string' },
  dir: { type: 'string' },
  status: { type: 'string' },
  'db-url': { type: 'string' },
  json: { type: 'boolean' },
  area: { type: 'string' },
  'on-prem': { type: 'boolean' },
  aws: { type: 'boolean' },
  azure: { type: 'boolean' },
  gcp: { type: 'boolean' },
  'read-only': { type: 'boolean' },
  'email-to': { type: 'string' },
  to: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  'backup-dir': { type: 'string' },
  set: { type: 'string', multiple: true },
  secret: { type: 'string', multiple: true },
  'no-dump': { type: 'boolean' },
  force: { type: 'boolean' },
  actor: { type: 'string' },
  'target-url': { type: 'string' },
  'target-host': { type: 'string' },
  'target-port': { type: 'string' },
  'target-database': { type: 'string' },
  'target-user': { type: 'string' },
  'target-password': { type: 'string' },
  'target-sslmode': { type: 'string' },
  'target-ca': { type: 'string' },
  'target-auth': { type: 'string' },
  'prepare-only': { type: 'boolean' },
  map: { type: 'string' },
  bucket: { type: 'string', multiple: true },
  prefix: { type: 'string' },
  overwrite: { type: 'boolean' },
  columns: { type: 'string' },
  'base-url': { type: 'string' },
  'no-secrets': { type: 'boolean' },
  'test-to': { type: 'string' },
  limit: { type: 'string' },
  email: { type: 'string' },
  password: { type: 'string' },
  org: { type: 'string' },
  name: { type: 'string' },
  'api-key': { type: 'string' },
  'if-missing': { type: 'boolean' },
  'activate-in': { type: 'string' },
  batch: { type: 'string' },
  restart: { type: 'boolean' },
  featured: { type: 'boolean' },
  all: { type: 'boolean' },
  out: { type: 'string' },
  tenant: { type: 'string' },
  ext: { type: 'string' },
  until: { type: 'string' },
  features: { type: 'string' },
  limits: { type: 'string' },
  reason: { type: 'string' },
  category: { type: 'string' },
  changed: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const

export type ParsedValues = ReturnType<typeof parse>['values']

function parse(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, strict: true, options: OPTIONS })
}

export type Command =
  | { kind: 'help' }
  | { kind: 'status' }
  | { kind: 'providers' }
  | { kind: 'doctor'; areas: ProviderArea[] }
  | { kind: 'history' }
  | { kind: 'instance-admins'; action: 'list' | 'add' | 'remove'; emails: string[] }
  | { kind: 'ui-switching'; action: 'status' | 'on' | 'off' }
  | { kind: 'housekeeping'; action: HousekeepingAction; args: string[] }
  | { kind: 'limits'; action: LimitsAction; args: string[] }
  | { kind: 'rollups'; action: RollupsAction }
  | { kind: 'egress'; action: EgressAction; args: string[] }
  | { kind: 'embed'; action: EmbedAction; args: string[] }
  | { kind: 'db'; action: 'migrate' | 'status' | 'repair'; rest: string[] }
  | { kind: 'ext'; action: 'migrate' | 'status' }
  | { kind: 'bootstrap' }
  | { kind: 'setup-code'; action: 'new' | 'status' }
  | { kind: 'storage-init' }
  | { kind: 'fonts'; action: 'status' | 'seed' | 'import'; args: string[] }
  | { kind: 'kms'; action: 'status' | 'rotate' | 'rewrap' | 'rewrap-keys' | 'prune' }
  | { kind: 'licence'; action: LicenceAction; args: string[] }
  | { kind: 'entitlements'; action: EntitlementsAction }

export class UsageError extends Error {}

/** argv → command (throws UsageError). Pure: no I/O. */
export function parseCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): { command: Command; values: ParsedValues } {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  const { values, positionals } = parsed
  const [verb, sub, ...rest] = positionals
  if (values.help || !verb) return { command: { kind: 'help' }, values }
  switch (verb) {
    case 'status':
      return { command: { kind: 'status' }, values }
    case 'providers':
      if (sub && sub !== 'list' && sub !== 'show') throw new UsageError(`Unknown command: providers ${sub}`)
      if (values.area && !parseArea(values.area)) throw new UsageError(`Unknown area "${values.area}"`)
      return { command: { kind: 'providers' }, values }
    case 'doctor': {
      const areas = (values.area ?? '').split(',').map((a) => a.trim()).filter(Boolean).map((a) => {
        const area = parseArea(a)
        if (!area) throw new UsageError(`Unknown area "${a}"`)
        return area
      })
      return { command: { kind: 'doctor', areas }, values }
    }
    case 'history':
      if (values.limit && !/^\d+$/.test(values.limit)) throw new UsageError('--limit must be a number')
      return { command: { kind: 'history' }, values }
    case 'instance-admins': {
      const action = (sub ?? 'list') as 'list' | 'add' | 'remove'
      if (!['list', 'add', 'remove'].includes(action)) throw new UsageError(`Unknown command: instance-admins ${sub}`)
      const emails = parseAdminEmails(rest)
      if (action !== 'list' && (!emails.length || emails.length !== rest.length)) throw new UsageError(`instance-admins ${action} needs one or more email addresses`)
      return { command: { kind: 'instance-admins', action, emails }, values }
    }
    case 'ui-switching': {
      const action = (sub ?? 'status') as 'status' | 'on' | 'off'
      if (!['status', 'on', 'off'].includes(action)) throw new UsageError(`Unknown command: ui-switching ${sub}`)
      if (rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      return { command: { kind: 'ui-switching', action }, values }
    }
    case 'rollups': {
      const action = (sub ?? 'status') as RollupsAction
      if (!ROLLUPS_ACTIONS.includes(action)) throw new UsageError(`Unknown command: rollups ${sub}`)
      if (values['max-seconds'] !== undefined && !(Number(values['max-seconds']) > 0)) throw new UsageError('--max-seconds must be a positive number')
      return { command: { kind: 'rollups', action }, values }
    }
    case 'egress': {
      const action = (sub ?? 'show') as EgressAction
      if (!(EGRESS_ACTIONS as readonly string[]).includes(action)) throw new UsageError(`Unknown command: egress ${sub}`)
      if (action === 'show' && rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (action.startsWith('allow') && !rest.length) throw new UsageError(`egress ${action} needs one or more hostnames, *.domain wildcards or CIDRs`)
      if (action.startsWith('remove') && !rest.length && !values.all) throw new UsageError(`egress ${action} needs entries to remove (or --all)`)
      return { command: { kind: 'egress', action, args: rest }, values }
    }
    case 'embed': {
      const action = (sub ?? 'show') as EmbedAction
      if (!(EMBED_ACTIONS as readonly string[]).includes(action)) throw new UsageError(`Unknown command: embed ${sub}`)
      if (action === 'show' && rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (action === 'allow' && !rest.length) throw new UsageError('embed allow needs one or more origins (https://intranet.example.com)')
      if (action === 'remove' && !rest.length && !values.all) throw new UsageError('embed remove needs origins to remove (or --all)')
      return { command: { kind: 'embed', action, args: rest }, values }
    }
    case 'housekeeping': {
      const action = (sub ?? 'show') as HousekeepingAction
      if (!['show', 'set', 'run'].includes(action)) throw new UsageError(`Unknown command: housekeeping ${sub}`)
      if (action === 'set') {
        if (rest.length !== 2) throw new UsageError('housekeeping set needs <setting> <value> (or `default`)')
        if (!resolveHousekeepingOption(rest[0])) throw new UsageError(`Unknown housekeeping setting "${rest[0]}"`)
      } else if (rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (values['dry-run'] && action !== 'run') throw new UsageError('--dry-run applies to housekeeping run only')
      return { command: { kind: 'housekeeping', action, args: rest }, values }
    }
    case 'limits': {
      const action = (sub ?? 'list') as LimitsAction
      if (!(LIMITS_ACTIONS as readonly string[]).includes(action)) throw new UsageError(`Unknown command: limits ${sub}`)
      if (action === 'list' && rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if ((action === 'get' || action === 'reset') && rest.length !== 1) throw new UsageError(`limits ${action} needs <key>`)
      if (action === 'set' && rest.length !== 2) throw new UsageError('limits set needs <key> <value>')
      return { command: { kind: 'limits', action, args: rest }, values }
    }
    case 'bootstrap':
      if (sub) throw new UsageError(`Unexpected argument: ${sub}`)
      return { command: { kind: 'bootstrap' }, values }
    case 'setup-code':
      if (rest.length || (sub && sub !== 'status')) throw new UsageError(`Unknown command: setup-code ${[sub, ...rest].join(' ')}`)
      return { command: { kind: 'setup-code', action: sub === 'status' ? 'status' : 'new' }, values }
    case 'storage':
      if (sub !== 'init' || rest.length) throw new UsageError(sub ? `Unknown command: storage ${sub}` : 'storage needs a command: init')
      return { command: { kind: 'storage-init' }, values }
    case 'fonts': {
      const action = (sub ?? 'status') as 'status' | 'seed' | 'import'
      if (!['status', 'seed', 'import'].includes(action)) throw new UsageError(`Unknown command: fonts ${sub}`)
      if (action === 'status' && rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (action === 'import' && rest.length !== 1) throw new UsageError('fonts import needs one folder')
      if (action === 'seed' && !rest.length && !values.featured) throw new UsageError('fonts seed needs one or more family names (or --featured)')
      return { command: { kind: 'fonts', action, args: rest }, values }
    }
    case 'kms': {
      const actions = ['status', 'rotate', 'rewrap', 'rewrap-keys', 'prune'] as const
      if (!actions.includes(sub as (typeof actions)[number]) || rest.length) throw new UsageError(sub ? `Unknown command: kms ${[sub, ...rest].join(' ')}` : `kms needs a command: ${actions.join(', ')}`)
      if (values['activate-in'] !== undefined && !/^\d+$/.test(values['activate-in'])) throw new UsageError('--activate-in must be a number of seconds')
      if (values.batch !== undefined && !/^\d+$/.test(values.batch)) throw new UsageError('--batch must be a number')
      return { command: { kind: 'kms', action: sub as (typeof actions)[number] }, values }
    }
    case 'licence':
    case 'license': {
      const action = (sub ?? 'status') as LicenceAction
      if (!['status', 'install', 'remove', 'request', 'export'].includes(action)) throw new UsageError(`Unknown command: licence ${sub}`)
      if (action === 'export' && (rest.length || !values.ext)) throw new UsageError('licence export needs --ext <extension> (e.g. --ext sharepoint)')
      if (action === 'install' && rest.length !== 1) throw new UsageError('licence install needs one licence file')
      if (action === 'remove' && (rest.length > 1 || (!rest.length && !values.all) || (rest.length && values.all))) throw new UsageError('licence remove needs one licence id, or --all')
      if ((action === 'status' || action === 'request') && rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (values.all && action !== 'remove') throw new UsageError('--all applies to licence remove only')
      return { command: { kind: 'licence', action, args: rest }, values }
    }
    case 'entitlements': {
      const action = (sub ?? 'list') as EntitlementsAction
      if (!['list', 'grant', 'revoke'].includes(action)) throw new UsageError(`Unknown command: entitlements ${sub}`)
      if (rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`)
      if (action !== 'list' && (!values.tenant || !values.ext)) throw new UsageError(`entitlements ${action} needs --tenant <workspace id> and --ext <extension id>`)
      return { command: { kind: 'entitlements', action }, values }
    }
    case 'db':
      if (!['migrate', 'status', 'repair'].includes(sub ?? '')) throw new UsageError(sub ? `Unknown command: db ${sub}` : 'db needs a command: migrate, status or repair')
      return { command: { kind: 'db', action: sub as 'migrate' | 'status' | 'repair', rest }, values }
    case 'ext':
      if (!['migrate', 'status'].includes(sub ?? '')) throw new UsageError(sub ? `Unknown command: ext ${sub}` : 'ext needs a command: migrate or status')
      return { command: { kind: 'ext', action: sub as 'migrate' | 'status' }, values }
    default:
      throw new UsageError(`Unknown command: ${verb}`)
  }
}

function dbUrlFrom(values: ParsedValues, env: NodeJS.ProcessEnv): string | undefined {
  return values['db-url'] || env.MIGRATION_DATABASE_URL || env.DATABASE_URL
}

const STATUS_MARK: Record<string, string> = { ok: 'ok', warn: 'WARN', fail: 'FAIL', skip: 'info' }

function printDoctor(io: CliIO, report: DoctorReport): void {
  let area: string | null = null
  for (const check of report.checks) {
    if (check.area !== area) { area = check.area; io.out(`${AREA_LABELS[check.area]}`) }
    io.out(`  [${STATUS_MARK[check.status].padEnd(4)}] ${check.name.padEnd(16)} ${check.detail}`)
  }
  io.out(report.ok ? 'All checks passed.' : 'Some checks failed.')
}

/**
 * No DATABASE_URL / --db-url: with the Supabase database provider and its
 * service-role key in the environment, status and doctor read the instance
 * (settings, data keys, the database checks) through the Supabase API
 * instead, as the app does. Null otherwise (config from the environment only).
 */
async function supabaseApi(io: CliIO): Promise<{ rpc: RpcClient; config: InstanceConfig } | null> {
  const { activeDbProvider, getServiceDb, hasServiceDb } = await import('@/lib/providers/db')
  if (activeDbProvider() !== 'supabase' || !hasServiceDb()) return null
  try {
    // Data keys first: encrypted settings may need them (as at app startup).
    const { bootstrapKms } = await import('@/lib/providers/kms/bootstrap')
    await bootstrapKms({ refresh: false, log: (line) => io.err(`warning: ${line}`) })
  } catch (error) {
    io.err(`warning: data keys not loaded: ${(error as Error).message}`)
  }
  const { getConfig } = await import('@/lib/config')
  return { rpc: getServiceDb(), config: await getConfig() }
}

async function withDb<T>(url: string | undefined, fn: (db: pg.Client | null) => Promise<T>, warn?: (line: string) => void): Promise<T> {
  const db = url ? await connect(url) : null
  try {
    // Data keys first: encrypted settings (and every command's secrets) may need them.
    if (db) for (const w of await loadCliKeyring(db)) warn?.(`warning: ${w}`)
    return await fn(db)
  } finally {
    await db?.end().catch(() => undefined)
  }
}

/**
 * A direct connection when DATABASE_URL / --db-url is set; otherwise, on the
 * Supabase provider with its service-role key, the service-role API
 * (dbUrl ''), or null (the caller says what to set).
 */
async function withStore<T>(url: string | undefined, io: CliIO, fn: (db: SqlClient, dbUrl: string, viaApi: boolean) => Promise<T>): Promise<T | null> {
  if (url) return withDb(url, (db) => fn(db!, url, false), io.err)
  const api = await supabaseApi(io)
  if (!api) return null
  return fn(serviceSqlClient(api.rpc as unknown as ServiceApiClient), '', true)
}

const NO_STORE = 'reach the app database (or, on the Supabase database provider, set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for configuration changes through its API)'

export async function run(argv: string[], io: CliIO = defaultIO): Promise<number> {
  // The install profile has its own flags (packages/admin/src/install-cli.ts).
  if (argv[0] === 'install') {
    const { runInstallCommand } = await import('./install-cli')
    return runInstallCommand(argv.slice(1), io)
  }
  // switch / rollback: the Infrastructure add-on's commands (their own flags), licence-checked here first.
  if (argv[0] === 'switch' || argv[0] === 'rollback') return runAddonCommand(argv[0], argv.slice(1), io)
  let command: Command
  let values: ParsedValues
  try {
    ({ command, values } = parseCommand(argv, io.env))
  } catch (error) {
    if (error instanceof UsageError) { io.err(error.message); io.err('Run `usertasks-admin --help` for usage.'); return 2 }
    throw error
  }
  const url = dbUrlFrom(values, io.env)
  const needDb = (what: string) => { io.err(`Set DATABASE_URL (or --db-url) to ${what}.`); return 2 }

  switch (command.kind) {
    case 'help':
      io.out(USAGE)
      return 0

    case 'providers': {
      const entries = filterCatalogue({ area: parseArea(values.area) ?? undefined, onPrem: values['on-prem'], aws: values.aws, azure: values.azure, gcp: values.gcp })
      if (values.json) { io.out(JSON.stringify(entries, null, 2)); return 0 }
      let area: string | null = null
      for (const e of entries) {
        if (e.area !== area) { area = e.area; io.out(`${AREA_LABELS[e.area]} (${areaName(e.area)})`) }
        const flags = [...catalogueBadges(e), ...(isDefaultProvider(e.area, e.id) ? ['default'] : []), `switch:${e.switch}`]
        io.out(`  ${e.id.padEnd(20)} ${e.label.padEnd(46)} ${flags.join(' ')}`)
        if (e.capabilities.length) io.out(`  ${''.padEnd(20)} capabilities: ${e.capabilities.join(', ')}`)
      }
      if (!entries.length) io.out('No providers match.')
      return 0
    }

    case 'status':
      return withDb(url, async (db) => {
        const warnings: string[] = []
        const api = db ? null : await supabaseApi(io)
        const { config } = db ? await loadInstanceConfig(db, (w) => warnings.push(w)) : { config: api?.config ?? resolveInstanceConfig(new Map()) }
        const report = await runDoctor({ config, sql: db, rpc: api?.rpc, storageWriteProbe: false, timeoutMs: 8_000 })
        let pgVersion: string | null = null
        let migration: string | null = null
        let housekeeping: Awaited<ReturnType<ReturnType<typeof sqlHousekeeping>['status']>> | null = null
        if (db) {
          const target = await describeTarget(db)
          pgVersion = `${Math.floor(target.serverVersion / 10000)}${target.supabase ? ' (Supabase)' : ''}`
          const applied = await readApplied(db)
          migration = applied.at(-1)?.version ?? null
          housekeeping = await sqlHousekeeping(db).status().catch(() => null)
        } else if (api) {
          const snap = await doctorApi(api.rpc).snapshot().catch(() => null)
          pgVersion = snap ? `${Math.floor(snap.version_num / 10000)} (Supabase API)` : 'Supabase API'
          migration = snap?.latest_migration ?? null
          housekeeping = await rpcHousekeeping(api.rpc).status().catch(() => null)
        }
        const licenceStore = db ? sqlLicenceStore(db) : api ? sqlLicenceStore(serviceSqlClient(api.rpc as unknown as ServiceApiClient)) : null
        const licence = licenceStore ? await licenceStatusLine(licenceStore, io.env).catch(() => null) : null
        const rows = PROVIDER_AREAS.map((area) => {
          const p = config.providers[area]
          const entry = catalogueEntry(area, p.id)
          return { area: areaName(area), provider: p.id, source: p.source, badges: entry ? catalogueBadges(entry) : [], health: report.areas[area] }
        })
        if (values.json) {
          io.out(JSON.stringify({ cli: VERSION, postgres: pgVersion, migration, areas: rows, checks: report.checks, housekeeping: housekeeping && { settings: housekeeping.settings, last_run: housekeeping.runs[0] ?? null, findings: housekeepingFindings(housekeeping) }, licence: licence && { summary: licence.line, licences: licence.licences, warnings: licence.warnings } }, null, 2))
          return report.ok ? 0 : 1
        }
        io.out(`usertasks-admin ${VERSION}${pgVersion ? ` · ${pgVersion === 'Supabase API' ? pgVersion : `PostgreSQL ${pgVersion}`}` : ' · no database access (no DATABASE_URL or Supabase service-role key): config from the environment only'}${migration ? ` · migration ${migration}` : ''}`)
        for (const row of rows) {
          io.out(`  ${row.area.padEnd(10)} ${row.provider.padEnd(20)} ${row.source.padEnd(9)} ${STATUS_MARK[row.health].padEnd(5)} ${row.badges.join(' ')}`)
        }
        if (db || api) io.out(`  ${'housekeeping'.padEnd(10)} ${housekeeping ? housekeepingSummary(housekeeping) : 'not installed (apply migration 20261109500000: usertasks-admin db migrate)'}`)
        for (const f of housekeeping ? housekeepingFindings(housekeeping) : []) if (f.level === 'warn') io.out(`  WARN ${f.name}: ${f.detail}`)
        if (licence) {
          io.out(`  ${'licence'.padEnd(10)} ${licence.line}`)
          for (const w of licence.warnings) if (w.level !== 'info') io.out(`  ${w.level === 'error' ? 'ERROR' : 'WARN'} licence: ${w.message}`)
        }
        for (const w of warnings) io.err(`warning: ${w}`)
        const failing = report.checks.filter((c) => c.status === 'fail')
        for (const c of failing) io.out(`  FAIL ${areaName(c.area)} ${c.name}: ${c.detail}`)
        if (failing.length) io.out('Run `usertasks-admin doctor` for every check.')
        return report.ok ? 0 : 1
      }, io.err)

    case 'doctor':
      return withDb(url, async (db) => {
        const api = db ? null : await supabaseApi(io)
        const { config } = db ? await loadInstanceConfig(db, io.err) : { config: api?.config ?? resolveInstanceConfig(new Map()) }
        const report = await runDoctor({ config, sql: db, rpc: api?.rpc, areas: command.areas, storageWriteProbe: !values['read-only'], emailTo: values['email-to'] })
        if (values.json) io.out(JSON.stringify(report, null, 2))
        else {
          if (api) io.out(`No DATABASE_URL: ${API_NOTE.charAt(0).toLowerCase()}${API_NOTE.slice(1)}`)
          printDoctor(io, report)
        }
        return report.ok ? 0 : 1
      }, io.err)

    case 'history': {
      const code = await withStore(url, io, async (db) => {
        if (!(await hasSwitchLog(db))) { io.err('No switch log in this database (apply the migrations: usertasks-admin db migrate).'); return 1 }
        const records = await listRecords(db, Number(values.limit ?? 20))
        if (values.json) { io.out(JSON.stringify(records.map((r) => ({ ...r, config_before: undefined, config_after: undefined })), null, 2)); return 0 }
        if (!records.length) io.out('No provider switches yet.')
        for (const r of records) {
          io.out(`${r.id}  ${r.started_at}  ${r.kind.padEnd(8)} ${(r.area === 'instance' ? 'instance' : areaName(r.area)).padEnd(9)} ${String(r.from_provider ?? '?')} → ${r.to_provider}  ${r.status}${r.actor ? `  ${r.actor}` : ''}`)
          if (r.error) io.out(`    error: ${r.error}`)
        }
        return 0
      })
      return code ?? needDb('read the switch log')
    }

    case 'instance-admins': {
      const code = await withStore(url, io, async (db) => {
        const rows = await readSettingRows(db)
        const current = parseAdminEmails(decodeSettings(rows).get(INSTANCE_ADMINS_SETTING))
        const fromEnv = parseAdminEmails(io.env.INSTANCE_ADMIN_EMAILS)
        if (command.action === 'list') {
          for (const e of current) io.out(`${e}  (instance setting)`)
          for (const e of fromEnv) io.out(`${e}  (INSTANCE_ADMIN_EMAILS)`)
          if (!current.length && !fromEnv.length) io.out('No instance admins: nobody can open Settings → Infrastructure.')
          return 0
        }
        const next = command.action === 'add'
          ? [...new Set([...current, ...command.emails])]
          : current.filter((e) => !command.emails.includes(e))
        await upsertSettingRow(db, encodeSetting(INSTANCE_ADMINS_SETTING, next, false))
        const warning = await notifyConfigChanged(db, [resolveInstanceConfig(decodeSettings(rows))])
        if (warning) io.err(`warning: ${warning}`)
        io.out(`Instance admins (setting): ${next.join(', ') || 'none'}`)
        return 0
      })
      return code ?? needDb('read and write instance settings')
    }

    case 'ui-switching': {
      const code = await withStore(url, io, async (db) => {
        const rows = await readSettingRows(db)
        const gate = () => switchingGate({ flag: io.env.INFRA_UI_SWITCHING, deploymentMode: io.env.DEPLOYMENT_MODE?.trim().toLowerCase() === 'cloud' ? 'cloud' : 'self_hosted', allowSetting: decodeSettings(rows).get(ALLOW_UI_SWITCHING_SETTING) })
        if (command.action !== 'status') {
          // Recorded in the switch log (area instance) like the page's Unlock / Lock.
          try {
            const result = await setUiSwitching(db, command.action === 'on', values.actor || defaultActor())
            if (result.warning) io.err(`warning: ${result.warning}`)
            if (result.record) io.out(`Recorded in the switch log: ${result.record.id} (usertasks-admin rollback ${result.record.id} --yes undoes it)`)
          } catch (error) {
            io.err((error as Error).message)
            return 1
          }
          rows.splice(0, rows.length, ...(await readSettingRows(db)))
        }
        const allowed = decodeSettings(rows).get(ALLOW_UI_SWITCHING_SETTING) === true
        const result = gate()
        io.out(`${ALLOW_UI_SWITCHING_SETTING} = ${allowed}${io.env.INFRA_UI_SWITCHING !== undefined ? ` · INFRA_UI_SWITCHING=${io.env.INFRA_UI_SWITCHING} (this shell)` : ''}`)
        io.out(result.enabled ? 'Provider changes from Settings → Infrastructure: allowed (with this environment).' : `Provider changes from Settings → Infrastructure: off — ${result.reason}`)
        return 0
      })
      return code ?? needDb('read and write instance settings')
    }

    case 'egress': {
      const code = await withStore(url, io, (db) => runEgressCommand(command.action, command.args, db, io, { json: values.json, all: values.all }))
      return code ?? needDb('read and write instance settings')
    }

    case 'embed': {
      const code = await withStore(url, io, (db) => runEmbedCommand(command.action, command.args, db, io, { json: values.json, all: values.all }))
      return code ?? needDb('read and write instance settings')
    }

    case 'rollups': {
      const opts = { tenant: values.tenant, from: values.from, to: values.to, maxSeconds: values['max-seconds'] ? Number(values['max-seconds']) : undefined, json: values.json }
      if (url) return withDb(url, (db) => runRollupsCommand(command.action, sqlRollupCall(db!), opts, io), io.err)
      const api = await supabaseApi(io)
      if (!api) return needDb('reach the app database')
      return runRollupsCommand(command.action, rpcRollupCall(api.rpc), opts, io)
    }

    case 'limits': {
      const code = await withStore(url, io, (db) => runLimitsCommand(command.action, command.args, db, {
        json: values.json, tenant: values.tenant, category: values.category, changed: values.changed === true, reason: values.reason, actor: values.actor || defaultActor(),
      }, io))
      return code ?? needDb('read and write instance settings')
    }

    case 'housekeeping':
      if (!url) return needDb('reach the app database')
      return withDb(url, (db) => runHousekeepingCommand(command.action, command.args, db!, {
        json: values.json, dryRun: values['dry-run'] === true, actor: values.actor || defaultActor(),
      }, io), io.err)

    case 'db':
      return runDb(command.action, command.rest, values, url, io)

    case 'ext':
      return runExt(command.action, values, url, io)

    case 'kms':
      if (!url) return needDb('reach the app database')
      return withDb(url, (db) => runKms(command.action, db!, values, io), io.err)

    case 'storage-init':
      return ensureStorageBuckets(io)

    case 'licence': {
      const code = await withStore(url, io, (db) => runLicence(command.action, command.args, {
        json: values.json, all: values.all, out: values.out, ext: values.ext, actor: values.actor || defaultActor(),
      }, sqlLicenceStore(db), io))
      return code ?? needDb('read and write the installed licences (instance settings)')
    }

    case 'entitlements': {
      const code = await withStore(url, io, (db) => runEntitlements(command.action, {
        json: values.json, tenant: values.tenant, ext: values.ext, until: values.until, features: values.features, limits: values.limits, actor: values.actor || defaultActor(),
      }, sqlLicenceStore(db), io))
      return code ?? needDb('read and write workspace entitlements')
    }

    case 'fonts':
      return runFonts(command.action, command.args, values, io)

    case 'bootstrap': {
      // The password may come from the environment instead of argv (process lists).
      const input = {
        email: values.email ?? '',
        password: values.password ?? io.env.BOOTSTRAP_PASSWORD ?? '',
        org: values.org ?? '',
        name: values.name,
        apiKeyName: values['api-key'],
        ifMissing: values['if-missing'] === true,
      }
      if (!checkBootstrapInput(input) && !providerEnvReady(io)) return 2
      return runBootstrap(input, io)
    }

    case 'setup-code':
      if (!providerEnvReady(io)) return 2
      return runSetupCode(command.action, io)
  }
}

async function runDb(action: 'migrate' | 'status' | 'repair', rest: string[], values: ParsedValues, url: string | undefined, io: CliIO): Promise<number> {
  if (!url) { io.err('Set DATABASE_URL (or MIGRATION_DATABASE_URL) to the database to migrate.'); return 2 }
  const dir = path.resolve(values.dir || io.env.MIGRATIONS_DIR || 'supabase/migrations')
  const files = loadMigrations(dir)
  const db = await connect(url)
  // Server NOTICEs (skipped optional sections, role fallbacks) are worth seeing.
  db.on('notice', (msg) => {
    if (!/(does not exist|already exists), skipping$/.test(msg.message ?? '')) io.out(`  notice: ${msg.message}`)
  })
  try {
    if (action === 'status') {
      const target = await describeTarget(db, values.owner)
      const rows = computeStatus(files, await readApplied(db))
      io.out(`Database: PostgreSQL ${Math.floor(target.serverVersion / 10000)} as ${target.currentUser}${target.supabase ? ' (Supabase)' : ''}`)
      for (const row of rows) io.out(`  ${row.version}  ${row.state.padEnd(12)}  ${row.name}`)
      const pending = rows.filter((r) => r.state === 'pending' || r.state === 'out_of_order').length
      io.out(pending ? `${pending} migration(s) to apply.` : 'Up to date.')
      return 0
    }
    if (action === 'repair') {
      if (values.status !== 'applied' && values.status !== 'reverted') { io.err('repair needs --status applied|reverted'); return 2 }
      const done = await repair(db, files, { status: values.status, versions: rest })
      io.out(`Marked ${values.status}: ${done.join(', ')}`)
      return 0
    }
    const result = await migrate(db, files, {
      dryRun: values['dry-run'],
      includeAll: values['include-all'],
      owner: values.owner,
      log: (line) => io.out(line),
    })
    for (const w of result.warnings) io.err(`warning: ${w}`)
    const t = result.target
    if (!t.supabase && t.owner !== 'postgres') io.out(`Objects owned by ${t.owner} (the dump's "postgres" ownership statements are pointed at it).`)
    if (values['dry-run']) io.out(result.pending.length ? `Would apply ${result.pending.length}: ${result.pending.join(', ')}` : 'Up to date.')
    else io.out(result.applied.length ? `Applied ${result.applied.length} migration(s).` : 'Up to date.')
    return 0
  } finally {
    await db.end()
  }
}

/** Extensions in this build: problems, and their migrations (status / apply). */
async function runExt(action: 'migrate' | 'status', values: ParsedValues, url: string | undefined, io: CliIO): Promise<number> {
  const [{ getServerExtensions, extensionProblems }, { getExtensionManifests }, ext] = await Promise.all([
    import('@/lib/extensions/server-registry'),
    import('@/lib/extensions/registry'),
    import('@/lib/admin/ops/extension-migrations'),
  ])
  for (const problem of extensionProblems()) io.err(`problem: ${problem}`)
  const manifests = getExtensionManifests().filter((m) => !values.ext || m.id === values.ext)
  if (!manifests.length) {
    io.out(values.ext ? `Extension "${values.ext}" is not in this build.` : 'No extensions in this build (USERTASKS_EXTENSIONS was empty).')
    return values.ext ? 1 : 0
  }
  if (!url) { io.err('Set DATABASE_URL (or MIGRATION_DATABASE_URL) to the database to migrate.'); return 2 }
  const servers = new Map(getServerExtensions().map((s) => [s.id, s]))
  const db = await connect(url)
  try {
    let failed = 0
    for (const manifest of manifests) {
      const files = ext.extensionMigrationFiles(manifest.id, servers.get(manifest.id)?.migrations ?? [])
      io.out(`${manifest.id}@${manifest.version}: ${files.length} migration(s)`)
      if (action === 'status') {
        for (const row of ext.extensionMigrationStatus(files, await ext.readExtensionApplied(db, manifest.id))) io.out(`  ${row.version}  ${row.state.padEnd(12)}  ${row.name}`)
        continue
      }
      try {
        const result = await ext.migrateExtension(db, manifest.id, files, { dryRun: values['dry-run'], owner: values.owner, log: (line) => io.out(`  ${line}`) })
        for (const w of result.warnings) io.err(`warning: ${w}`)
        io.out(values['dry-run'] ? `  would apply ${result.pending.length}` : `  applied ${result.applied.length}`)
      } catch (error) {
        failed++
        io.err((error as Error).message)
      }
    }
    return failed ? 1 : 0
  } finally {
    await db.end()
  }
}

/**
 * bootstrap / setup-code from a source checkout: load .env.local and .env
 * (never overriding what's set), then say plainly what's missing — the
 * usual cause is running from another folder.
 */
/** --db-url / --actor from an add-on command's arguments (the add-on parses the rest). */
export function globalFlags(argv: string[]): { dbUrl?: string; actor?: string } {
  const out: { dbUrl?: string; actor?: string } = {}
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf('=')
    const flag = eq > 0 ? argv[i].slice(0, eq) : argv[i]
    const value = eq > 0 ? argv[i].slice(eq + 1) : argv[i + 1]
    if (flag === '--db-url' && value) out.dbUrl = value
    if (flag === '--actor' && value) out.actor = value
  }
  return out
}

export const ADDON_CLI_MISSING = (name: string) =>
  `usertasks-admin ${name} is part of the Infrastructure add-on, a paid extension that is not in this build. ` +
  'This instance keeps running on its current providers without it (status, doctor and history work as before). ' +
  'To change providers: get the add-on and a licence (Settings → Extensions and Settings → Licence, or usertasks-admin licence install <file>), ' +
  'then run this command from a build that includes it.'

export const ADDON_CLI_CLOUD = (name: string) =>
  `usertasks-admin ${name} is not available on UserTasks Cloud (DEPLOYMENT_MODE=cloud): the Infrastructure add-on and every other ` +
  'paid extension are for self-hosted installs only. The cloud deployment keeps its providers; status, doctor and history work as before.'

/** DEPLOYMENT_MODE=cloud in the CLI's environment (lib/config/bootstrap reads it the same way). */
function cloudDeployment(env: NodeJS.ProcessEnv): boolean {
  return env.DEPLOYMENT_MODE?.trim().toLowerCase() === 'cloud'
}

/**
 * `usertasks-admin switch|rollback`: refused on UserTasks Cloud (paid
 * extensions are self-hosted only, exit 2); else run by the Infrastructure add-on when
 * this build includes it and the instance has a licence for
 * infrastructure-separation (the licences installed in the database and
 * USERTASKS_LICENCE[_FILE], checked offline; an expired licence works for 24
 * hours, then changes stop). Otherwise a clear refusal (exit 2).
 */
export async function runAddonCommand(name: 'switch' | 'rollback', argv: string[], io: CliIO): Promise<number> {
  if (cloudDeployment(io.env)) { io.err(ADDON_CLI_CLOUD(name)); return 2 }
  const { getServerExtensions } = await import('@/lib/extensions/server-registry')
  const ext = getServerExtensions().find((s) => s.infrastructure?.cli?.[name])
  if (!ext) { io.err(ADDON_CLI_MISSING(name)); return 2 }
  const command = ext.infrastructure!.cli![name]
  const flags = globalFlags(argv)
  const url = flags.dbUrl || io.env.MIGRATION_DATABASE_URL || io.env.DATABASE_URL
  const withAddonStore = <T,>(fn: (db: SqlClient, dbUrl: string, viaApi: boolean) => Promise<T>) => withStore(url, io, fn)
  if (argv.includes('--help') || argv.includes('-h')) { io.out(command.usage); return 0 }
  const refusal = await withAddonStore(async (db) => {
    const { LICENCES_SETTING, envLicences, storedLicences } = await import('@/lib/licensing/store')
    const { instanceHostnames } = await import('@/lib/licensing/instance')
    const { infrastructureDecision } = await import('@/lib/infrastructure/licence-gate')
    const { licensingDeps } = await import('@/lib/licensing/service')
    const store = sqlLicenceStore(db)
    const stored = storedLicences(await store.readSetting(LICENCES_SETTING)).map((raw) => ({ source: 'setting' as const, raw }))
    const instanceId = await store.readSetting('instance.id')
    const decision = infrastructureDecision([...stored, ...(await envLicences({ env: io.env }))], {
      instanceId: typeof instanceId === 'string' ? instanceId : null, hostnames: instanceHostnames(io.env.APP_URL),
    }, licensingDeps.now(), licensingDeps.keyring())
    if (!decision.allowed) return `usertasks-admin ${name} needs a licence for the Infrastructure add-on: ${decision.reason ?? 'not licensed'} The current providers keep running.`
    if (decision.reason) io.err(`warning: ${decision.reason}`)
    return ''
  })
  if (refusal === null) { io.err(`Set DATABASE_URL (or --db-url) to ${NO_STORE}.`); return 2 }
  if (refusal) { io.err(refusal); return 2 }
  return command.run({ argv, io, withStore: withAddonStore, actor: flags.actor || defaultActor() })
}

export function providerEnvReady(io: CliIO, dir: string = process.cwd()): boolean {
  const loaded = loadLocalEnv(dir, io.env)
  const missing = missingProviderEnv(io.env)
  if (!missing.length) return true
  io.err(missingEnvMessage(missing, dir, loaded))
  return false
}
