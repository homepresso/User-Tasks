/* eslint-disable @typescript-eslint/no-explicit-any -- Cloud Storage JSON is free-form */
import { randomUUID } from 'node:crypto'
import { MAX_BINARY_RESPONSE_BYTES, readCappedBody } from '@/lib/integrations/http'
import { parseServiceAccount } from '../../gcp/auth'
import { firebaseDownloadUrl, newDownloadToken, signStorageUrl } from '../signing'
import { api, bad, fail, intIn, isSet, jsonIn, truthy, txt, type FbCtx, type Op, type OpResult } from './common'

/**
 * Cloud Storage for Firebase actions (the project's Firebase bucket by
 * default; any bucket the account can reach with `bucket`). Uploads take a
 * workflow file, base64 or text; downloads become a workflow file. Signed
 * URLs are V4, signed locally with the key. Role: roles/storage.objectAdmin
 * on the bucket (roles/storage.objectViewer for reads; ACL changes need
 * roles/storage.admin and a bucket without uniform bucket-level access).
 */

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

function bucketOf(ctx: FbCtx, values: Record<string, any>): string {
  const b = (txt(values.bucket) || ctx.settings.storageBucket).replace(/^gs:\/\//, '').replace(/\/+$/, '')
  if (!b) bad('No bucket: set Storage bucket on the connector or pass bucket.', 'MISSING_INPUT')
  if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(b)) bad(`"${b}" is not a valid bucket name.`)
  return b
}

function objectName(v: unknown, name = 'object_path'): string {
  const o = txt(v).replace(/^\/+/, '')
  if (!o) bad(`Input "${name}" is required.`, 'MISSING_INPUT')
  if (Buffer.byteLength(o) > 1024) bad(`${name} must be at most 1024 bytes.`)
  if (/[\r\n]/.test(o) || o === '.' || o === '..') bad(`${name} is not a valid object name.`)
  return o
}

const objUrl = (ctx: FbCtx, bucket: string, object: string) => `${api(ctx, 'storage')}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}`

function plainObject(o: any): Record<string, any> {
  const tokens = String(o?.metadata?.firebaseStorageDownloadTokens ?? '').split(',').filter(Boolean)
  const { firebaseStorageDownloadTokens: _t, ...custom } = o?.metadata ?? {}
  return {
    name: o?.name ?? null,
    bucket: o?.bucket ?? null,
    size: isSet(o?.size) ? Number(o.size) : null,
    content_type: o?.contentType ?? null,
    updated: o?.updated ?? null,
    created: o?.timeCreated ?? null,
    md5_hash: o?.md5Hash ?? null,
    generation: o?.generation ?? null,
    cache_control: o?.cacheControl ?? null,
    metadata: custom,
    has_download_token: tokens.length > 0,
    gs_uri: o?.bucket && o?.name ? `gs://${o.bucket}/${o.name}` : null,
  }
}

function notFoundHint(ctx: FbCtx, values: Record<string, any>, res: { status: number; data: any }): string | undefined {
  if (res.status !== 404) return undefined
  if (/bucket/i.test(JSON.stringify(res.data ?? '')) && ctx.settings.storageBucketDefaulted && !isSet(values.bucket)) {
    return `The default bucket ${ctx.settings.storageBucket} does not exist: projects created before October 2024 use <project>.appspot.com. Set Storage bucket on the connector (Firebase console → Storage).`
  }
  return 'Check the bucket and object path.'
}

const listObjects: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const pageSize = intIn(values.page_size, 'page_size', { min: 1, max: 1000 }) ?? 1000
  const all = truthy(values.all_pages)
  const maxPages = Math.min(intIn(values.max_pages, 'max_pages', { min: 1 }) ?? 10, 50)
  const params = new URLSearchParams({ maxResults: String(pageSize) })
  if (isSet(values.prefix)) params.set('prefix', txt(values.prefix))
  if (truthy(values.folders_only) || isSet(values.delimiter)) params.set('delimiter', txt(values.delimiter) || '/')
  if (isSet(values.match_glob)) params.set('matchGlob', txt(values.match_glob))
  const items: any[] = []
  const prefixes: string[] = []
  let token = txt(values.page_token)
  let pages = 0
  do {
    if (token) params.set('pageToken', token)
    const res = await ctx.client.request('GET', `${api(ctx, 'storage')}/storage/v1/b/${encodeURIComponent(bucket)}/o?${params}`)
    if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
    items.push(...(res.data?.items ?? []))
    prefixes.push(...(res.data?.prefixes ?? []))
    token = txt(res.data?.nextPageToken)
    pages++
  } while (all && token && pages < maxPages && items.length < 5_000 && ctx.client.remainingMs() > 1_500)
  const objects = items.map(plainObject)
  return { status: 200, data: { objects, rows: objects, folders: prefixes, count: objects.length, nextPageToken: token || null, pages, truncated: Boolean(all && token), bucket } }
}

const getMetadata: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const res = await ctx.client.request('GET', objUrl(ctx, bucket, object))
  if (res.status === 404 && truthy(values.missing_ok)) return { status: 200, data: { exists: false, name: object, bucket } }
  if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
  return { status: 200, data: { exists: true, ...plainObject(res.data) } }
}

const download: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const res = await ctx.client.requestRaw('GET', `${objUrl(ctx, bucket, object)}?alt=media`, undefined, { headers: { Accept: '*/*' } })
  if (res.status >= 400) {
    const text = await res.text().catch(() => '')
    let data: any = null
    try { data = JSON.parse(text) } catch { data = { _raw: text.slice(0, 2000) } }
    return fail({ status: res.status, data, headers: {}, url: '', method: 'GET' }, notFoundHint(ctx, values, { status: res.status, data }))
  }
  const bytes = await readCappedBody(res, MAX_BINARY_RESPONSE_BYTES)
  const contentType = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim()
  const name = txt(values.file_name) || object.split('/').pop() || 'download'
  if (truthy(values.as_text)) {
    if (bytes.byteLength > 5 * 1024 * 1024) bad('as_text reads files up to 5 MB; download it as a file instead.')
    return { status: 200, data: { name: object, bucket, content_type: contentType, size: bytes.byteLength, text: bytes.toString('utf8') } }
  }
  const file = await ctx.files.store(new Uint8Array(bytes), name, contentType)
  return { status: 200, data: { name: object, bucket, content_type: contentType, size: bytes.byteLength, file } }
}

/** multipart/related body: JSON metadata then the bytes. */
export function multipartRelated(metadata: Record<string, any>, bytes: Uint8Array, contentType: string, boundary = `ut-${randomUUID()}`): { body: Uint8Array; contentType: string } {
  const head = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`)
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return { body: new Uint8Array(Buffer.concat([head, Buffer.from(bytes), tail])), contentType: `multipart/related; boundary=${boundary}` }
}

/**
 * Optional image resize before upload (sharp): fit inside max width / height
 * (never enlarged), EXIF rotation applied, re-encoded as JPEG at
 * jpeg_quality (default 82) when a quality or JPEG output is asked for.
 */
export async function maybeResize(src: { bytes: Uint8Array; contentType: string; name: string }, values: Record<string, any>): Promise<{ bytes: Uint8Array; contentType: string; name: string; resized?: boolean }> {
  const width = intIn(values.resize_max_width, 'resize_max_width', { min: 1, max: 10_000 })
  const height = intIn(values.resize_max_height, 'resize_max_height', { min: 1, max: 10_000 })
  const quality = intIn(values.jpeg_quality, 'jpeg_quality', { min: 1, max: 100 })
  if (!width && !height && !quality) return src
  const { default: sharp } = await import('sharp')
  let image = sharp(Buffer.from(src.bytes), { failOn: 'error' }).rotate()
  try { await image.metadata() } catch { return bad('resize / jpeg_quality need an image file (JPEG, PNG, WebP, GIF, AVIF or TIFF).') }
  if (width || height) image = image.resize({ width, height, fit: 'inside', withoutEnlargement: true })
  const toJpeg = Boolean(quality) || /jpe?g/i.test(src.contentType)
  const out = toJpeg ? await image.jpeg({ quality: quality ?? 82, mozjpeg: true }).toBuffer() : await image.toBuffer()
  const meta = await sharp(out).metadata()
  const contentType = toJpeg ? 'image/jpeg' : `image/${meta.format ?? 'png'}`
  return { bytes: new Uint8Array(out), contentType, name: src.name, resized: true }
}

async function uploadBytes(ctx: FbCtx, values: Record<string, any>): Promise<{ bytes: Uint8Array; contentType: string; name: string }> {
  const given = [isSet(values.file), isSet(values.content_base64), values.content_text !== undefined && values.content_text !== null && values.content_text !== ''].filter(Boolean).length
  if (given !== 1) bad('Give exactly one of file (a workflow file), content_base64 or content_text.', 'MISSING_INPUT')
  if (isSet(values.file)) return ctx.files.load(values.file)
  if (isSet(values.content_base64)) {
    const b64 = txt(values.content_base64).replace(/^data:[^;,]+;base64,/, '')
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64.replace(/\s+/g, ''))) bad('content_base64 is not base64.')
    return { bytes: new Uint8Array(Buffer.from(b64, 'base64')), contentType: 'application/octet-stream', name: 'upload' }
  }
  return { bytes: new Uint8Array(Buffer.from(String(values.content_text), 'utf8')), contentType: 'text/plain; charset=utf-8', name: 'upload.txt' }
}

const upload: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  let src: { bytes: Uint8Array; contentType: string; name: string; resized?: boolean } = await uploadBytes(ctx, values)
  if (src.bytes.byteLength > MAX_UPLOAD_BYTES) bad(`Uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`)
  src = await maybeResize(src, values)
  const contentType = (src.resized ? src.contentType : txt(values.content_type) || src.contentType) || 'application/octet-stream'
  const custom = jsonIn(values.metadata, 'metadata') ?? {}
  if (typeof custom !== 'object' || Array.isArray(custom)) bad('metadata must be a JSON object of string values.')
  const metadata: Record<string, any> = { name: object, contentType, metadata: Object.fromEntries(Object.entries(custom).map(([k, v]) => [k, String(v)])) }
  if (isSet(values.cache_control)) metadata.cacheControl = txt(values.cache_control)
  const token = truthy(values.create_download_url) ? newDownloadToken() : null
  if (token) metadata.metadata.firebaseStorageDownloadTokens = token
  const mp = multipartRelated(metadata, src.bytes, contentType)
  const pre = truthy(values.if_not_exists) ? '&ifGenerationMatch=0' : ''
  const url = `${api(ctx, 'storage')}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart${pre}`
  const raw = await ctx.client.requestRaw('POST', url, mp.body, { headers: { 'Content-Type': mp.contentType }, timeoutMs: 120_000 })
  const text = await raw.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { data = { _raw: text.slice(0, 2000) } }
  if (raw.status >= 400) {
    return fail({ status: raw.status, data, headers: {}, url, method: 'POST' }, raw.status === 412 ? 'The object already exists (if_not_exists).' : notFoundHint(ctx, values, { status: raw.status, data }))
  }
  return { status: 200, data: { ...plainObject(data), ...(token ? { download_url: firebaseDownloadUrl(bucket, object, token) } : {}) } }
}

const deleteObject: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const res = await ctx.client.request('DELETE', objUrl(ctx, bucket, object))
  if (res.status === 404 && truthy(values.missing_ok)) return { status: 200, data: { deleted: false, name: object, bucket } }
  if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
  return { status: 200, data: { deleted: true, name: object, bucket } }
}

async function rewrite(ctx: FbCtx, values: Record<string, any>): Promise<OpResult & { src?: { bucket: string; object: string } }> {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const destBucket = txt(values.destination_bucket) ? bucketOf(ctx, { bucket: values.destination_bucket }) : bucket
  const dest = objectName(values.destination_path, 'destination_path')
  if (destBucket === bucket && dest === object) bad('The destination is the same object.')
  let token = ''
  for (let i = 0; i < 20; i++) {
    const url = `${objUrl(ctx, bucket, object)}/rewriteTo/b/${encodeURIComponent(destBucket)}/o/${encodeURIComponent(dest)}${token ? `?rewriteToken=${encodeURIComponent(token)}` : ''}`
    const res = await ctx.client.request('POST', url, {})
    if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
    if (res.data?.done) return { status: 200, data: { ...plainObject(res.data.resource), source: `gs://${bucket}/${object}` }, src: { bucket, object } }
    token = txt(res.data?.rewriteToken)
    if (!token || ctx.client.remainingMs() < 2_000) break
  }
  return { status: 504, data: { done: false }, error_message: 'COPY_TIMEOUT (HTTP 504): The copy did not finish in time; very large objects may need several calls.' }
}

const copyObject: Op = async (ctx, values) => {
  const res = await rewrite(ctx, values)
  const { src: _s, ...out } = res
  return out
}

const moveObject: Op = async (ctx, values) => {
  const res = await rewrite(ctx, values)
  if (res.status >= 400 || !res.src) { const { src: _s, ...out } = res; return out }
  const del = await ctx.client.request('DELETE', objUrl(ctx, res.src.bucket, res.src.object))
  if (del.status >= 400 && del.status !== 404) return fail(del, 'The copy was made but the source could not be deleted.')
  return { status: 200, data: { ...res.data, moved: true } }
}

const signedUrl: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const sa = parseServiceAccount(ctx.authCfg.service_account_json)
  const method = (txt(values.method) || 'GET').toUpperCase()
  if (!['GET', 'PUT', 'HEAD', 'DELETE'].includes(method)) bad('method must be GET (download), PUT (upload), HEAD or DELETE.')
  const query: Record<string, string> = {}
  if (isSet(values.download_file_name)) query['response-content-disposition'] = `attachment; filename="${txt(values.download_file_name).replace(/["\\\r\n]/g, '_')}"`
  let signed
  try {
    signed = signStorageUrl({
      bucket, object, clientEmail: sa.client_email, privateKey: sa.private_key, method,
      expiresInSeconds: intIn(values.expires_in_seconds, 'expires_in_seconds') ?? 900,
      contentType: method === 'PUT' && isSet(values.content_type) ? txt(values.content_type) : undefined,
      query, now: ctx.now?.(),
    })
  } catch (error: any) {
    return bad(String(error?.message ?? error))
  }
  return { status: 200, data: { url: signed.url, method: signed.method, expires_at: signed.expires_at, bucket, object }, redact: true, redactKeys: ['url'] }
}

const downloadUrl: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const res = await ctx.client.request('GET', objUrl(ctx, bucket, object))
  if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
  let token = String(res.data?.metadata?.firebaseStorageDownloadTokens ?? '').split(',').filter(Boolean)[0]
  let created = false
  if (!token) {
    token = newDownloadToken()
    const patch = await ctx.client.request('PATCH', objUrl(ctx, bucket, object), { metadata: { firebaseStorageDownloadTokens: token } })
    if (patch.status >= 400) return fail(patch)
    created = true
  }
  return { status: 200, data: { download_url: firebaseDownloadUrl(bucket, object, token), token_created: created, bucket, object } }
}

const setPublic: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const makePublic = isSet(values.public) ? truthy(values.public) : true
  const res = makePublic
    ? await ctx.client.request('POST', `${objUrl(ctx, bucket, object)}/acl`, { entity: 'allUsers', role: 'READER' })
    : await ctx.client.request('DELETE', `${objUrl(ctx, bucket, object)}/acl/allUsers`)
  if (res.status === 404 && !makePublic) return { status: 200, data: { public: false, bucket, object, changed: false } }
  if (res.status >= 400) {
    const uniform = /uniform bucket-level access/i.test(JSON.stringify(res.data ?? ''))
    return fail(res, uniform ? 'The bucket uses uniform bucket-level access (object ACLs are off): use Get Download URL or Create Signed URL instead.' : undefined)
  }
  return { status: 200, data: { public: makePublic, bucket, object, changed: true, ...(makePublic ? { public_url: `https://storage.googleapis.com/${bucket}/${object.split('/').map(encodeURIComponent).join('/')}` } : {}) } }
}

const updateMetadata: Op = async (ctx, values) => {
  const bucket = bucketOf(ctx, values)
  const object = objectName(values.object_path)
  const body: Record<string, any> = {}
  const custom = jsonIn(values.metadata, 'metadata')
  if (custom) body.metadata = Object.fromEntries(Object.entries(custom).map(([k, v]) => [k, v === null ? null : String(v)]))
  if (isSet(values.content_type)) body.contentType = txt(values.content_type)
  if (isSet(values.cache_control)) body.cacheControl = txt(values.cache_control)
  if (!Object.keys(body).length) bad('Nothing to update: give metadata, content_type or cache_control.', 'MISSING_INPUT')
  const res = await ctx.client.request('PATCH', objUrl(ctx, bucket, object), body)
  if (res.status >= 400) return fail(res, notFoundHint(ctx, values, res))
  return { status: 200, data: plainObject(res.data) }
}

export const STORAGE_OPS: Record<string, Op> = {
  st_list: listObjects,
  st_get_metadata: getMetadata,
  st_update_metadata: updateMetadata,
  st_download: download,
  st_upload: upload,
  st_delete: deleteObject,
  st_copy: copyObject,
  st_move: moveObject,
  st_signed_url: signedUrl,
  st_download_url: downloadUrl,
  st_set_public: setPublic,
}
