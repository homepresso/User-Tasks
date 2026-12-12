/**
 * Builds the OpenAPI 3.1 document for /api/v1 from the endpoint registry.
 *
 * Served at GET /api/v1/openapi.json and written to packages/sdk/openapi.json
 * by `npm run openapi:gen` (checked in; `npm run openapi:check` fails on drift).
 * Vendor extensions consumed by the SDK/CLI:
 *   - x-permission:     permission key the endpoint requires (null = any caller)
 *   - x-usertasks-cli:  { resource, verb, positional, listKey } command metadata
 *   - x-usertasks-envelope: false when the route returns a bare JSON body
 *   - x-usertasks-stream: true for Server-Sent Events endpoints
 *   - x-usertasks-async: true when `?async=true` / `Prefer: respond-async`
 *     returns 202 with a background job (GET /jobs/{id}, /jobs/{id}/result)
 *   - x-usertasks-download: true when the success response is a file
 */

import { z } from 'zod'
import { API_ENDPOINTS } from './index'
import { eventSchema } from './events'
import { acceptedJobResponse } from './jobs'
import type { EndpointDef } from './registry'
import { hoistSharedSchemas } from './openapi-components'

export const API_VERSION = '1.0.0'

type JsonSchema = Record<string, unknown>

function toSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const json = z.toJSONSchema(schema, { io, unrepresentable: 'any', target: 'draft-2020-12' }) as JsonSchema
  delete json.$schema
  return json
}

function toParameters(schema: z.ZodType | undefined, location: 'path' | 'query') {
  if (!schema) return []
  const json = toSchema(schema, 'input')
  const required = new Set((json.required as string[] | undefined) ?? [])
  return Object.entries((json.properties ?? {}) as Record<string, JsonSchema>).map(([name, propSchema]) => {
    const { description, ...rest } = propSchema
    return {
      name,
      in: location,
      required: location === 'path' ? true : required.has(name),
      ...(description ? { description } : {}),
      schema: rest,
    }
  })
}

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
})

function buildOperation(endpoint: EndpointDef) {
  const envelope = endpoint.envelope !== false
  const status = String(endpoint.successStatus ?? 200)
  const dataSchema = endpoint.response ? toSchema(endpoint.response, 'output') : {}
  const successSchema = envelope
    ? {
        type: 'object',
        required: ['success', 'data'],
        properties: { success: { type: 'boolean', const: true }, data: dataSchema },
      }
    : dataSchema

  const isPublic = endpoint.auth === 'none'
  const isInstanceAdmin = endpoint.auth === 'instance_admin'
  const responses: Record<string, unknown> = {
    [status]: endpoint.stream
      ? { description: 'Event stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }
      : endpoint.download
        ? { description: 'The file', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }
        : { description: 'Success', content: { 'application/json': { schema: successSchema } } },
  }
  if (endpoint.async) {
    responses['202'] = {
      description: 'Accepted (async=true or Prefer: respond-async): a background job. Poll GET /jobs/{id}; the result is GET /jobs/{id}/result.',
      headers: { Location: { description: 'The job: /api/v1/jobs/{id}', schema: { type: 'string' } } },
      content: { 'application/json': { schema: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', const: true }, data: toSchema(acceptedJobResponse, 'output') } } } },
    }
  }
  if (endpoint.body || endpoint.query || endpoint.params) responses['400'] = errorResponse('Validation failed')
  if (isInstanceAdmin) {
    responses['401'] = errorResponse('No bearer token')
    responses['403'] = errorResponse('Not the instance admin token (workspace API keys and OAuth tokens are refused)')
    responses['404'] = errorResponse(endpoint.params ? 'Not found, or the instance admin API is off (INSTANCE_ADMIN_TOKEN unset)' : 'The instance admin API is off (INSTANCE_ADMIN_TOKEN unset)')
    responses['429'] = errorResponse('Rate limited')
  } else if (!isPublic) {
    responses['401'] = errorResponse('Missing, invalid or expired credential')
    responses['403'] = errorResponse('Credential lacks the required permission or resource scope')
  }
  if (endpoint.params && !isInstanceAdmin) responses['404'] = errorResponse('Not found')

  const parameters: Array<Record<string, unknown>> = [...toParameters(endpoint.params, 'path'), ...toParameters(endpoint.query, 'query')]
  if (endpoint.async) {
    parameters.push(
      { name: 'async', in: 'query', required: false, description: 'true: run as a background job and return 202 with it (same as Prefer: respond-async)', schema: { type: 'string', enum: ['true', 'false'] } },
      { name: 'Prefer', in: 'header', required: false, description: 'respond-async: run as a background job (202)', schema: { type: 'string' } },
    )
  }

  return {
    operationId: endpoint.operationId,
    summary: endpoint.summary,
    ...(describe(endpoint) ? { description: describe(endpoint) } : {}),
    tags: endpoint.tags,
    ...(isPublic ? { security: [] } : isInstanceAdmin ? { security: [{ instanceAdminToken: [] }] } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(endpoint.body
      ? { requestBody: { required: true, content: requestContent(endpoint) } }
      : {}),
    responses,
    'x-permission': endpoint.permission,
    ...(envelope && !endpoint.stream && !endpoint.download ? {} : { 'x-usertasks-envelope': false }),
    ...(endpoint.stream ? { 'x-usertasks-stream': true } : {}),
    ...(endpoint.async ? { 'x-usertasks-async': true } : {}),
    ...(endpoint.download ? { 'x-usertasks-download': true } : {}),
    ...(endpoint.cli
      ? { 'x-usertasks-cli': { ...endpoint.cli, ...(endpoint.listKey ? { listKey: endpoint.listKey } : {}) } }
      : {}),
    ...(endpoint.extension ? { 'x-usertasks-extension': endpoint.extension } : {}),
  }
}

/** JSON body, plus the multipart/form-data form when the endpoint accepts uploads. */
function requestContent(endpoint: EndpointDef): Record<string, unknown> {
  const json = toSchema(endpoint.body!, 'input')
  const content: Record<string, unknown> = { 'application/json': { schema: json } }
  if (endpoint.multipart) {
    const replaced = new Set(Object.values(endpoint.multipart.files).flatMap((f) => [f.name, f.content]))
    const properties: Record<string, unknown> = {}
    for (const [name, prop] of Object.entries((json.properties ?? {}) as Record<string, unknown>)) {
      if (!replaced.has(name)) properties[name] = prop
    }
    for (const field of Object.keys(endpoint.multipart.files)) properties[field] = { type: 'string', format: 'binary' }
    content['multipart/form-data'] = { schema: { type: 'object', properties, required: Object.keys(endpoint.multipart.files) } }
  }
  return content
}

const ROUND_TRIP_NOTE = 'The body may also be the matching GET response, edited: read-only fields are ignored and null for a field that cannot be null means unchanged.'

function describe(endpoint: EndpointDef): string | undefined {
  if (!endpoint.roundTrip) return endpoint.description
  return endpoint.description ? `${endpoint.description} ${ROUND_TRIP_NOTE}` : ROUND_TRIP_NOTE
}

/**
 * The document for `endpoints` (default: the core registry). The served
 * document adds the endpoints of the extensions compiled into the build
 * (app/api/v1/openapi.json); the checked-in file is core only.
 */
export function buildOpenApiDocument(endpoints: readonly EndpointDef[] = API_ENDPOINTS) {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const endpoint of endpoints) {
    const item = (paths[endpoint.path] ??= {})
    item[endpoint.method.toLowerCase()] = buildOperation(endpoint)
  }
  const tags = Array.from(new Set(endpoints.flatMap((endpoint) => endpoint.tags))).map((name) => ({ name }))

  // Body schemas repeat large shared shapes (app specs, widget configs,
  // workflow definitions…): emit each once under components/schemas.
  const event = toSchema(eventSchema, 'output')
  const roots: Parameters<typeof hoistSharedSchemas>[0] = [{ schema: event as never, qualified: ['Event'] }]
  for (const endpoint of endpoints) {
    const op = paths[endpoint.path][endpoint.method.toLowerCase()] as {
      requestBody?: { content: Record<string, { schema: never }> }
      responses: Record<string, { content?: Record<string, { schema: never }> }>
    }
    for (const [type, media] of Object.entries(op.requestBody?.content ?? {})) {
      roots.push({ schema: media.schema, qualified: [endpoint.operationId, type === 'application/json' ? 'Body' : 'Form'] })
    }
    for (const [status, response] of Object.entries(op.responses)) {
      for (const media of Object.values(response.content ?? {})) {
        roots.push({ schema: media.schema, qualified: [endpoint.operationId, status === '202' ? 'Accepted' : 'Response'] })
      }
    }
  }
  const schemas = hoistSharedSchemas(roots, {
    Error: {
      type: 'object',
      required: ['success', 'error'],
      properties: {
        success: { type: 'boolean', const: false },
        error: { type: 'string' },
        code: { type: 'string', description: 'Machine-readable error code (newer endpoints)' },
        details: { description: 'Structured detail, e.g. validation issues' },
      },
    },
    Event: event as never,
  })

  return {
    openapi: '3.1.0',
    info: {
      title: 'UserTasks API',
      version: API_VERSION,
      description: 'Public REST API. Successful responses use the `{ success: true, data }` envelope unless marked `x-usertasks-envelope: false`; errors are `{ success: false, error, code?, details? }`. List endpoints accept `limit`/`offset`.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers: [{ url: '/api/v1' }],
    security: [{ bearerAuth: [] }],
    tags,
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'An API key, or an OAuth access token (uoa_…) issued by /api/oauth/token.',
        },
        instanceAdminToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'The instance admin token (the server\'s INSTANCE_ADMIN_TOKEN): /admin/* operations only.',
        },
      },
      schemas,
    },
  }
}

/** Canonical serialisation used for both the served and the checked-in file. */
export function serializeOpenApiDocument(endpoints: readonly EndpointDef[] = API_ENDPOINTS): string {
  return `${JSON.stringify(buildOpenApiDocument(endpoints), null, 2)}\n`
}
