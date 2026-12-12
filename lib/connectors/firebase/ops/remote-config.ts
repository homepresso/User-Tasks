/* eslint-disable @typescript-eslint/no-explicit-any -- Remote Config JSON is free-form */
import { api, bad, fail, intIn, isSet, jsonIn, project, required, truthy, txt, type FbCtx, type Op } from './common'

/**
 * Firebase Remote Config (REST v1): read the template (with its ETag),
 * publish a template (If-Match the ETag; validate_only = dry run), set one
 * parameter (read-modify-write with the ETag), list versions and roll back.
 * Role: roles/firebaseremoteconfig.admin (…viewer for reads).
 */

const rcUrl = (ctx: FbCtx, values: Record<string, any>) => `${api(ctx, 'firebaseremoteconfig')}/v1/projects/${encodeURIComponent(project(ctx, values))}/remoteConfig`

/** Parameters as plain { key: default value } (the value as text, as Remote Config stores it). */
export function plainParameters(template: any): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  const take = (params: Record<string, any> | undefined) => {
    for (const [k, p] of Object.entries(params ?? {})) out[k] = p?.defaultValue?.value ?? null
  }
  take(template?.parameters)
  for (const group of Object.values(template?.parameterGroups ?? {})) take((group as any)?.parameters)
  return out
}

const getTemplate: Op = async (ctx, values) => {
  const version = intIn(values.version_number, 'version_number', { min: 1 })
  const res = await ctx.client.request('GET', `${rcUrl(ctx, values)}${version ? `?versionNumber=${version}` : ''}`)
  if (res.status >= 400) return fail(res)
  return { status: 200, data: { template: res.data, etag: res.headers.etag ?? null, version: res.data?.version ?? null, parameters: plainParameters(res.data) } }
}

const publish: Op = async (ctx, values) => {
  const template = jsonIn(values.template_json, 'template_json')
  if (!template || typeof template !== 'object' || Array.isArray(template)) bad('template_json must be the whole Remote Config template object (from Get Remote Config Template).', 'MISSING_INPUT')
  const etag = txt(values.etag) || (truthy(values.force) ? '*' : '')
  if (!etag) bad('Give the etag from Get Remote Config Template (or force: true to overwrite whatever is published).', 'MISSING_INPUT')
  const { version: _v, ...body } = template
  const dry = truthy(values.validate_only)
  const res = await ctx.client.request('PUT', `${rcUrl(ctx, values)}${dry ? '?validateOnly=true' : ''}`, body, { headers: { 'If-Match': etag, 'Content-Type': 'application/json; UTF-8' } })
  if (res.status >= 400) return fail(res, res.status === 412 || /etag/i.test(JSON.stringify(res.data ?? '')) ? 'The template was changed since it was read: read it again, re-apply the change and publish with the new etag.' : undefined)
  return { status: 200, data: { published: !dry, validate_only: dry, etag: res.headers.etag ?? null, version: res.data?.version ?? null, parameters: plainParameters(res.data) } }
}

/** Read, change one parameter's default value (or remove it), publish with the ETag; retried once on a concurrent change. */
const setParameter: Op = async (ctx, values) => {
  const key = required(values, 'key')
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key)) bad('key must start with a letter or _ and use letters, digits and _.')
  const remove = truthy(values.remove)
  if (!remove && values.value === undefined) bad('Give value (or remove: true).', 'MISSING_INPUT')
  const valueText = typeof values.value === 'string' ? values.value : JSON.stringify(values.value)
  for (let attempt = 0; attempt < 2; attempt++) {
    const got = await ctx.client.request('GET', rcUrl(ctx, values))
    if (got.status >= 400) return fail(got)
    const etag = got.headers.etag
    const { version: _v, ...template } = got.data ?? {}
    template.parameters = { ...(template.parameters ?? {}) }
    let groupName: string | null = null
    for (const [g, group] of Object.entries<any>(template.parameterGroups ?? {})) if (group?.parameters?.[key]) groupName = g
    const container = groupName ? template.parameterGroups[groupName].parameters : template.parameters
    const before = container[key]?.defaultValue?.value ?? null
    if (remove) delete container[key]
    else {
      container[key] = {
        ...(container[key] ?? {}),
        defaultValue: { value: valueText },
        ...(isSet(values.description) ? { description: txt(values.description) } : {}),
        ...(isSet(values.value_type) ? { valueType: txt(values.value_type).toUpperCase() } : container[key]?.valueType ? {} : { valueType: 'STRING' }),
      }
    }
    const dry = truthy(values.validate_only)
    const put = await ctx.client.request('PUT', `${rcUrl(ctx, values)}${dry ? '?validateOnly=true' : ''}`, template, { headers: { 'If-Match': etag ?? '*', 'Content-Type': 'application/json; UTF-8' } })
    if (put.status === 412 && attempt === 0) continue
    if (put.status >= 400) return fail(put)
    return { status: 200, data: { key, before, after: remove ? null : valueText, removed: remove, validate_only: dry, version: put.data?.version ?? null, etag: put.headers.etag ?? null } }
  }
  return { status: 409, data: {}, error_message: 'ABORTED (HTTP 409): The template kept changing while it was being updated; retry.' }
}

const listVersions: Op = async (ctx, values) => {
  const params = new URLSearchParams()
  const size = intIn(values.page_size, 'page_size', { min: 1, max: 300 })
  if (size) params.set('pageSize', String(size))
  if (isSet(values.page_token)) params.set('pageToken', txt(values.page_token))
  const res = await ctx.client.request('GET', `${rcUrl(ctx, values)}:listVersions${params.size ? `?${params}` : ''}`)
  if (res.status >= 400) return fail(res)
  const versions = (res.data?.versions ?? []).map((v: any) => ({
    version_number: v.versionNumber ?? null, update_time: v.updateTime ?? null, update_origin: v.updateOrigin ?? null,
    update_type: v.updateType ?? null, updated_by: v.updateUser?.email ?? null, description: v.description ?? null, rollback_source: v.rollbackSource ?? null,
  }))
  return { status: 200, data: { versions, rows: versions, nextPageToken: res.data?.nextPageToken ?? null } }
}

const rollback: Op = async (ctx, values) => {
  const version = intIn(values.version_number, 'version_number', { min: 1 })
  if (!version) bad('Input "version_number" is required.', 'MISSING_INPUT')
  const res = await ctx.client.request('POST', `${rcUrl(ctx, values)}:rollback`, { versionNumber: String(version) })
  if (res.status >= 400) return fail(res)
  return { status: 200, data: { rolled_back_to: version, version: res.data?.version ?? null, etag: res.headers.etag ?? null, parameters: plainParameters(res.data) } }
}

export const REMOTE_CONFIG_OPS: Record<string, Op> = {
  rc_get: getTemplate,
  rc_publish: publish,
  rc_set_parameter: setParameter,
  rc_list_versions: listVersions,
  rc_rollback: rollback,
}
