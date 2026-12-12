import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { API_ENDPOINTS } from '@/lib/api-schemas'
import { toRouteSegmentPath } from '@/lib/api-schemas/registry'
import { buildOpenApiDocument, serializeOpenApiDocument } from '@/lib/api-schemas/openapi'

const ROOT = join(__dirname, '..')
const V1_DIR = join(ROOT, 'app', 'api', 'v1')
const METHOD_EXPORT = /export\s+(?:async\s+function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g

/**
 * The extension catch-all (/api/v1/ext/<id>/…) dispatches to the endpoints of
 * the extensions compiled into the build (lib/extensions/api.ts); they are
 * added to the served OpenAPI document at runtime, not to API_ENDPOINTS.
 */
const EXTENSION_DISPATCH_DIR = join(V1_DIR, 'ext')

function findRouteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (full === EXTENSION_DISPATCH_DIR) return []
    if (statSync(full).isDirectory()) return findRouteFiles(full)
    return name === 'route.ts' ? [full] : []
  })
}

/** "METHOD /segment/[id]" for every exported handler under app/api/v1. */
function implementedOperations(): string[] {
  const ops: string[] = []
  for (const file of findRouteFiles(V1_DIR)) {
    const routeDir = relative(V1_DIR, join(file, '..')).split(sep).join('/')
    const routePath = `/${routeDir}`
    for (const match of readFileSync(file, 'utf8').matchAll(METHOD_EXPORT)) {
      ops.push(`${match[1]} ${routePath}`)
    }
  }
  return ops.sort()
}

describe('api endpoint registry', () => {
  it('registers every /api/v1 route handler and nothing else', () => {
    const registered = API_ENDPOINTS.map((endpoint) => `${endpoint.method} ${toRouteSegmentPath(endpoint.path)}`).sort()
    expect(registered).toEqual(implementedOperations())
  })

  it('has unique operation ids and method+path pairs', () => {
    const ids = API_ENDPOINTS.map((endpoint) => endpoint.operationId)
    expect(new Set(ids).size).toBe(ids.length)
    const keys = API_ENDPOINTS.map((endpoint) => `${endpoint.method} ${endpoint.path}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('declares path params for every templated path segment', () => {
    for (const endpoint of API_ENDPOINTS) {
      const names = [...endpoint.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])
      const declared = endpoint.params ? Object.keys((endpoint.params as unknown as { shape?: object }).shape ?? {}) : []
      expect(declared.sort(), `${endpoint.method} ${endpoint.path}`).toEqual(names.sort())
    }
  })

  it('gives every list endpoint a listKey and unique CLI commands', () => {
    const commands = new Set<string>()
    for (const endpoint of API_ENDPOINTS) {
      if (endpoint.operationId.startsWith('list')) expect(endpoint.listKey, endpoint.operationId).toBeTruthy()
      if (!endpoint.cli) continue
      const command = `${endpoint.cli.resource} ${endpoint.cli.verb}`
      expect(commands.has(command), command).toBe(false)
      commands.add(command)
    }
  })
})

describe('openapi document', () => {
  it('builds a 3.1 document with the vendor extensions and bearer auth', () => {
    const doc = JSON.parse(JSON.stringify(buildOpenApiDocument()))
    expect(doc.openapi).toBe('3.1.0')
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' })

    const listWorkflows = doc.paths['/workflows'].get
    expect(listWorkflows['x-permission']).toBe('workflows.view')
    expect(listWorkflows['x-usertasks-cli']).toEqual({ resource: 'workflows', verb: 'list', listKey: 'workflows' })
    expect(listWorkflows.parameters.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['limit', 'offset', 'active']))

    const getWorkflow = doc.paths['/workflows/{id}'].get
    expect(getWorkflow.parameters.find((p: { name: string }) => p.name === 'id')).toMatchObject({ in: 'path', required: true })

    const start = doc.paths['/workflows/start'].post
    expect(start.requestBody.content['application/json'].schema.required).toEqual(['workflow_id'])

    expect(doc.paths['/openapi.json'].get.security).toEqual([])
    expect(doc.paths['/tasks/ingest'].post['x-usertasks-envelope']).toBe(false)
  })

  it('matches the checked-in packages/sdk/openapi.json (run `npm run openapi:gen`)', () => {
    expect(readFileSync(join(ROOT, 'packages', 'sdk', 'openapi.json'), 'utf8')).toBe(serializeOpenApiDocument())
  })

  // GET /api/v1/openapi.json is prerendered; Vercel refuses static bodies over
  // 20 MB (FALLBACK_BODY_TOO_LARGE). Shared subtrees must stay hoisted into
  // components/schemas.
  it('stays well under the 20 MB static body limit', () => {
    expect(Buffer.byteLength(serializeOpenApiDocument())).toBeLessThan(15 * 1024 * 1024)
  })

  it('hoists shared schemas into components and every $ref resolves', () => {
    const doc = JSON.parse(serializeOpenApiDocument())
    expect(serializeOpenApiDocument()).toBe(serializeOpenApiDocument())
    const names = new Set(Object.keys(doc.components.schemas))
    expect(names.size).toBeGreaterThan(10)
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9._-]+$/)
    const refs: string[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object') {
        const ref = (value as { $ref?: unknown }).$ref
        if (typeof ref === 'string') refs.push(ref)
        Object.values(value).forEach(walk)
      }
    }
    walk(doc)
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/'), ref).toBe(true)
      expect(names.has(ref.slice('#/components/schemas/'.length)), ref).toBe(true)
    }
    // A hoisted component is used at least twice (single uses are inlined).
    const counts = new Map<string, number>()
    for (const ref of refs) counts.set(ref, (counts.get(ref) ?? 0) + 1)
    for (const [ref, n] of counts) expect(n, ref).toBeGreaterThanOrEqual(2)
  })
})
