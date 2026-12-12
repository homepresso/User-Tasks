import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Client-bundle canary (pen test 2026-12-09 V-4): lib/config/bootstrap.ts is
 * reachable from client code (through lib/config/public.ts), so its module
 * ships in browser chunks. No value leaks — the browser has no server env —
 * but nothing reachable from a 'use client' module may READ a secret: no
 * call to a secret getter, no readEnv / process.env of a secret-shaped name,
 * no import of the secret-holding config modules. This walks the static
 * import graph from every 'use client' module (stopping at 'use server'
 * action modules, skipping type-only imports) and checks each module reached.
 *
 * Why not `import 'server-only'`: the worker, scheduler and CLIs run lib/
 * under plain Node (tsx) and next.config.ts loads lib/csp.ts → bootstrap;
 * `server-only` throws outside a react-server bundle, so it would break them.
 */
const ROOT = process.cwd()
const EXTS = ['.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx']
// The clause never runs past the start of the next import / export statement.
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?((?:(?!\n\s*(?:import|export)\b)[^'";])*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)(?!\s*\.)/g

function resolve(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? join(ROOT, spec.slice(2)) : spec.startsWith('.') ? join(dirname(from), spec) : null
  if (!base) return null
  if (existsSync(base) && statSync(base).isFile()) return base
  for (const e of EXTS) if (existsSync(base + e)) return base + e
  return null
}

const sources = new Map<string, string>()
const read = (f: string) => { let s = sources.get(f); if (s === undefined) { s = readFileSync(f, 'utf8'); sources.set(f, s) } return s }

function deps(file: string): string[] {
  const out: string[] = []
  for (const m of read(file).matchAll(IMPORT_RE)) {
    if (m[1]) continue
    const clause = m[2]
    if (clause && /^\s*\{[^}]*\}\s*from\s+$/.test(clause)) {
      const names = clause.replace(/^\s*\{|\}\s*from\s+$/g, '').split(',').map((x) => x.trim()).filter(Boolean)
      if (names.length && names.every((x) => x.startsWith('type '))) continue
    }
    const r = resolve(file, m[3] ?? m[4])
    if (r) out.push(r)
  }
  return out
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    if (n === 'node_modules' || n.startsWith('.')) return []
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) && !n.endsWith('.d.ts') ? [p] : []
  })
}

/** Every module reachable from client code, with one importer chain each. */
function clientReachable(): Map<string, string | null> {
  const isClient = (f: string) => /^\s*['"]use client['"]/.test(read(f))
  const isServerActions = (f: string) => /^\s*['"]use server['"]/.test(read(f))
  const seen = new Map<string, string | null>()
  const queue = ['app', 'components', 'lib', 'hooks'].filter((d) => existsSync(join(ROOT, d))).flatMap((d) => files(join(ROOT, d))).filter(isClient)
  for (const c of queue) seen.set(c, null)
  while (queue.length) {
    const f = queue.shift()!
    if (seen.get(f) !== null && isServerActions(f)) continue
    for (const d of deps(f)) if (!seen.has(d)) { seen.set(d, f); queue.push(d) }
  }
  return seen
}

const chain = (seen: Map<string, string | null>, f: string) => {
  const out: string[] = []
  for (let x: string | null | undefined = f; x; x = seen.get(x)) out.unshift(relative(ROOT, x))
  return out.join(' -> ')
}

describe('client bundle canary', () => {
  const seen = clientReachable()

  it('reaches the client graph (sanity)', () => {
    expect(seen.size).toBeGreaterThan(100)
    expect(seen.has(join(ROOT, 'lib/config/public.ts'))).toBe(true)
  })

  it('no client-reachable module reads a server secret', () => {
    const SECRET_GETTERS = /\b(supabaseServiceRoleKey|databaseUrl|supabaseJwtSecret|processorSecret)\s*\(/
    const SECRET_ENV = /(?:readEnv\(\s*|process\.env\.|process\.env\[\s*)['"]?([A-Z0-9_]*(?:SECRET|SERVICE_ROLE|PRIVATE_KEY|PASSWORD|DATABASE_URL|ENCRYPTION_KEY|JWT|SIGNING_KEY|API_KEY|TOKEN)[A-Z0-9_]*)/
    const SECRET_MODULES = ['lib/config/secret-refs.ts', 'lib/config/tenant-secret-refs.ts', 'lib/config/signing.ts', 'lib/secrets.ts', 'lib/encryption.ts'].map((p) => join(ROOT, p))
    const offenders: string[] = []
    for (const f of seen.keys()) {
      if (f === join(ROOT, 'lib/config/bootstrap.ts')) continue // defines the getters; nothing in the client graph calls them
      if (SECRET_MODULES.includes(f)) { offenders.push(`${chain(seen, f)} (secret module)`); continue }
      const src = read(f)
      const getter = SECRET_GETTERS.exec(src)
      const env = SECRET_ENV.exec(src)
      if (getter) offenders.push(`${chain(seen, f)} calls ${getter[1]}()`)
      else if (env) offenders.push(`${chain(seen, f)} reads ${env[1]}`)
    }
    expect(offenders).toEqual([])
  })
})
