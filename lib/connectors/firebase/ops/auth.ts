/* eslint-disable @typescript-eslint/no-explicit-any -- Identity Toolkit JSON is free-form */
import { createCustomToken, verifyFirebaseIdToken } from '../auth'
import { api, bad, fail, intIn, isSet, jsonIn, listIn, project, required, truthy, txt, type FbCtx, type Op } from './common'

/**
 * Firebase Authentication admin actions through the Identity Toolkit REST
 * API (projects/<p>/accounts…) with the service account — what the Admin
 * SDK's auth() does. Users come back in a plain shape (uid, email,
 * display_name, disabled, custom_claims as an object, providers …).
 * Role: roles/firebaseauth.admin (roles/firebaseauth.viewer for reads).
 */

const accountsUrl = (ctx: FbCtx, values: Record<string, any>) => `${api(ctx, 'identitytoolkit')}/v1/projects/${encodeURIComponent(project(ctx, values))}/accounts`

const ms = (v: unknown) => (isSet(v) ? new Date(Number(v)).toISOString() : null)

/** Identity Toolkit user → plain user. */
export function plainUser(u: any): Record<string, any> {
  let claims: Record<string, any> = {}
  if (u?.customAttributes) { try { claims = JSON.parse(u.customAttributes) } catch { claims = {} } }
  return {
    uid: u?.localId ?? null,
    email: u?.email ?? null,
    email_verified: Boolean(u?.emailVerified),
    phone_number: u?.phoneNumber ?? null,
    display_name: u?.displayName ?? null,
    photo_url: u?.photoUrl ?? null,
    disabled: Boolean(u?.disabled),
    custom_claims: claims,
    providers: (u?.providerUserInfo ?? []).map((p: any) => p?.providerId).filter(Boolean),
    tenant_id: u?.tenantId ?? null,
    created_at: ms(u?.createdAt),
    last_sign_in_at: ms(u?.lastLoginAt),
    last_refresh_at: u?.lastRefreshAt ?? null,
    tokens_valid_after: isSet(u?.validSince) ? new Date(Number(u.validSince) * 1000).toISOString() : null,
  }
}

const E164 = /^\+[1-9]\d{1,14}$/

function userFields(values: Record<string, any>): Record<string, any> {
  const body: Record<string, any> = {}
  if (isSet(values.email)) body.email = txt(values.email)
  if (isSet(values.password)) {
    if (txt(values.password).length < 6) bad('password must be at least 6 characters.')
    body.password = txt(values.password)
  }
  if (isSet(values.display_name)) body.displayName = txt(values.display_name)
  if (isSet(values.photo_url)) body.photoUrl = txt(values.photo_url)
  if (isSet(values.phone_number)) {
    if (!E164.test(txt(values.phone_number))) bad('phone_number must be in E.164 form, e.g. +14155550123.')
    body.phoneNumber = txt(values.phone_number)
  }
  if (isSet(values.email_verified)) body.emailVerified = truthy(values.email_verified)
  return body
}

async function lookup(ctx: FbCtx, values: Record<string, any>, by: Record<string, string[]>) {
  return ctx.client.request('POST', `${accountsUrl(ctx, values)}:lookup`, by)
}

const getUser: Op = async (ctx, values) => {
  const by: Record<string, string[]> = {}
  if (isSet(values.uid)) by.localId = [txt(values.uid)]
  else if (isSet(values.email)) by.email = [txt(values.email)]
  else if (isSet(values.phone_number)) by.phoneNumber = [txt(values.phone_number)]
  else bad('Give uid, email or phone_number.', 'MISSING_INPUT')
  const res = await lookup(ctx, values, by)
  if (res.status >= 400) return fail(res)
  const user = res.data?.users?.[0]
  if (!user) {
    if (truthy(values.missing_ok)) return { status: 200, data: { found: false, uid: null } }
    return { status: 404, data: { found: false }, error_message: 'USER_NOT_FOUND (HTTP 404): No Firebase Authentication user matches.' }
  }
  return { status: 200, data: { found: true, ...plainUser(user) } }
}

const getUsers: Op = async (ctx, values) => {
  const uids = listIn(values.uids)
  const emails = listIn(values.emails)
  if (uids.length + emails.length === 0) bad('Give uids or emails.', 'MISSING_INPUT')
  if (uids.length + emails.length > 100) bad('Get Users looks up at most 100 users per call.')
  const res = await lookup(ctx, values, { ...(uids.length ? { localId: uids } : {}), ...(emails.length ? { email: emails } : {}) })
  if (res.status >= 400) return fail(res)
  const users = (res.data?.users ?? []).map(plainUser)
  const seen = new Set(users.flatMap((u: any) => [u.uid, u.email]))
  return { status: 200, data: { users, count: users.length, not_found: [...uids, ...emails].filter((x) => !seen.has(x)) } }
}

const listUsers: Op = async (ctx, values) => {
  const pageSize = intIn(values.page_size, 'page_size', { min: 1, max: 1000 }) ?? 1000
  const all = truthy(values.all_pages)
  const maxPages = Math.min(intIn(values.max_pages, 'max_pages', { min: 1 }) ?? 10, 50)
  const users: any[] = []
  let token = txt(values.page_token)
  let pages = 0
  do {
    const q = `maxResults=${pageSize}${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}`
    const res = await ctx.client.request('GET', `${accountsUrl(ctx, values)}:batchGet?${q}`)
    if (res.status >= 400) return fail(res)
    users.push(...(res.data?.users ?? []).map(plainUser))
    token = txt(res.data?.nextPageToken)
    pages++
  } while (all && token && pages < maxPages && users.length < 5_000 && ctx.client.remainingMs() > 1_500)
  return { status: 200, data: { users, count: users.length, nextPageToken: token || null, pages, truncated: Boolean(all && token) } }
}

const createUser: Op = async (ctx, values) => {
  const body = userFields(values)
  if (isSet(values.uid)) body.localId = txt(values.uid)
  if (isSet(values.disabled)) body.disabled = truthy(values.disabled)
  if (!body.email && !body.phoneNumber && !body.localId) bad('Give at least an email, phone_number or uid.', 'MISSING_INPUT')
  const res = await ctx.client.request('POST', accountsUrl(ctx, values), body)
  if (res.status >= 400) return fail(res, /EXISTS/.test(JSON.stringify(res.data ?? '')) ? 'A user with this email, phone number or uid already exists.' : undefined)
  const uid = res.data?.localId
  const claims = jsonIn(values.custom_claims, 'custom_claims')
  if (uid && claims && Object.keys(claims).length) {
    const set = await setClaims(ctx, { ...values, uid, custom_claims: claims })
    if (set.status >= 400) return set
  }
  const got = await lookup(ctx, values, { localId: [uid] })
  return { status: 200, data: got.status < 400 && got.data?.users?.[0] ? plainUser(got.data.users[0]) : { uid, email: res.data?.email ?? null } }
}

async function update(ctx: FbCtx, values: Record<string, any>, body: Record<string, any>) {
  const uid = required(values, 'uid')
  const res = await ctx.client.request('POST', `${accountsUrl(ctx, values)}:update`, { localId: uid, ...body })
  if (res.status >= 400) return fail(res, /USER_NOT_FOUND/.test(JSON.stringify(res.data ?? '')) ? 'No user has this uid.' : undefined)
  return null
}

async function reread(ctx: FbCtx, values: Record<string, any>) {
  const got = await lookup(ctx, values, { localId: [txt(values.uid)] })
  if (got.status >= 400) return fail(got)
  return { status: 200, data: plainUser(got.data?.users?.[0] ?? { localId: values.uid }) }
}

const updateUser: Op = async (ctx, values) => {
  const body = userFields(values)
  const deleteAttribute: string[] = []
  const deleteProvider: string[] = []
  if (values.display_name === null || txt(values.display_name) === '__delete__') { delete body.displayName; deleteAttribute.push('DISPLAY_NAME') }
  if (values.photo_url === null || txt(values.photo_url) === '__delete__') { delete body.photoUrl; deleteAttribute.push('PHOTO_URL') }
  if (truthy(values.remove_phone_number)) { delete body.phoneNumber; deleteProvider.push('phone') }
  if (isSet(values.disabled)) body.disableUser = truthy(values.disabled)
  if (deleteAttribute.length) body.deleteAttribute = deleteAttribute
  if (deleteProvider.length) body.deleteProvider = deleteProvider
  if (!Object.keys(body).length) bad('Nothing to update: give at least one field.', 'MISSING_INPUT')
  return (await update(ctx, values, body)) ?? reread(ctx, values)
}

const setDisabled = (disabled: boolean): Op => async (ctx, values) => (await update(ctx, values, { disableUser: disabled })) ?? reread(ctx, values)

async function setClaims(ctx: FbCtx, values: Record<string, any>) {
  let claims = jsonIn(values.custom_claims, 'custom_claims') ?? {}
  if (typeof claims !== 'object' || Array.isArray(claims)) bad('custom_claims must be a JSON object, e.g. {"admin": true}.')
  if (truthy(values.merge)) {
    const got = await lookup(ctx, values, { localId: [required(values, 'uid')] })
    if (got.status >= 400) return fail(got)
    claims = { ...(plainUser(got.data?.users?.[0] ?? {}).custom_claims ?? {}), ...claims }
    for (const [k, v] of Object.entries(claims)) if (v === null) delete claims[k]
  }
  const json = JSON.stringify(claims)
  if (Buffer.byteLength(json) > 1000) bad('Custom claims must be at most 1000 bytes of JSON.')
  const reserved = ['acr', 'amr', 'at_hash', 'aud', 'auth_time', 'azp', 'cnf', 'c_hash', 'exp', 'firebase', 'iat', 'iss', 'jti', 'nbf', 'nonce', 'sub']
  const badKeys = Object.keys(claims).filter((k) => reserved.includes(k))
  if (badKeys.length) bad(`Custom claims use reserved names: ${badKeys.join(', ')}.`)
  return (await update(ctx, values, { customAttributes: json })) ?? reread(ctx, values)
}

const revokeTokens: Op = async (ctx, values) => {
  const validSince = String(Math.floor((ctx.now?.() ?? new Date()).getTime() / 1000))
  const failed = await update(ctx, values, { validSince })
  if (failed) return failed
  return { status: 200, data: { uid: txt(values.uid), revoked: true, tokens_valid_after: new Date(Number(validSince) * 1000).toISOString() } }
}

const deleteUser: Op = async (ctx, values) => {
  const uid = required(values, 'uid')
  const res = await ctx.client.request('POST', `${accountsUrl(ctx, values)}:delete`, { localId: uid })
  if (res.status >= 400) return fail(res)
  return { status: 200, data: { uid, deleted: true } }
}

const deleteUsers: Op = async (ctx, values) => {
  const uids = listIn(values.uids)
  if (!uids.length) bad('uids needs at least one uid.', 'MISSING_INPUT')
  if (uids.length > 1000) bad('Delete Users deletes at most 1000 users per call.')
  const res = await ctx.client.request('POST', `${accountsUrl(ctx, values)}:batchDelete`, { localIds: uids, force: true })
  if (res.status >= 400) return fail(res)
  const errors = (res.data?.errors ?? []).map((e: any) => ({ uid: uids[e.index] ?? null, message: e.message }))
  return { status: 200, data: { requested: uids.length, deleted_count: uids.length - errors.length, errors } }
}

const LINK_TYPES: Record<string, string> = { password_reset: 'PASSWORD_RESET', email_verification: 'VERIFY_EMAIL', sign_in: 'EMAIL_SIGNIN', verify_and_change_email: 'VERIFY_AND_CHANGE_EMAIL' }

const emailLink: Op = async (ctx, values) => {
  const kind = txt(values.link_type) || 'password_reset'
  const requestType = LINK_TYPES[kind]
  if (!requestType) bad(`link_type must be one of ${Object.keys(LINK_TYPES).join(', ')}.`)
  const body: Record<string, any> = { requestType, email: required(values, 'email'), returnOobLink: true }
  if (requestType === 'VERIFY_AND_CHANGE_EMAIL') body.newEmail = required(values, 'new_email')
  if (isSet(values.continue_url)) body.continueUrl = txt(values.continue_url)
  if (requestType === 'EMAIL_SIGNIN') {
    if (!body.continueUrl) bad('A sign-in link needs continue_url (the page that completes sign-in).', 'MISSING_INPUT')
    body.canHandleCodeInApp = true
  } else if (isSet(values.handle_in_app)) body.canHandleCodeInApp = truthy(values.handle_in_app)
  if (isSet(values.link_domain)) body.linkDomain = txt(values.link_domain)
  const res = await ctx.client.request('POST', `${accountsUrl(ctx, values)}:sendOobCode`, body)
  if (res.status >= 400) return fail(res, /EMAIL_NOT_FOUND|USER_NOT_FOUND/.test(JSON.stringify(res.data ?? '')) ? 'No user has this email.' : undefined)
  // The link signs the person in or resets their password: a secret.
  return { status: 200, data: { link: res.data?.oobLink ?? null, email: res.data?.email ?? body.email, link_type: kind }, redact: true, redactKeys: ['link'] }
}

const verifyIdToken: Op = async (ctx, values) => {
  const projectId = project(ctx, values)
  try {
    const claims = await verifyFirebaseIdToken(required(values, 'id_token'), projectId, { fetchImpl: ctx.fetchImpl, nowSec: ctx.now ? Math.floor(ctx.now().getTime() / 1000) : undefined })
    if (truthy(values.check_revoked)) {
      const got = await lookup(ctx, values, { localId: [claims.uid] })
      if (got.status >= 400) return fail(got)
      const user = got.data?.users?.[0]
      if (!user) return { status: 401, data: { valid: false, reason: 'user_deleted' }, error_message: 'ID_TOKEN_REVOKED (HTTP 401): The user no longer exists.' }
      if (user.disabled) return { status: 401, data: { valid: false, reason: 'user_disabled', uid: claims.uid }, error_message: 'USER_DISABLED (HTTP 401): The user is disabled.' }
      if (isSet(user.validSince) && claims.auth_time < Number(user.validSince)) {
        return { status: 401, data: { valid: false, reason: 'revoked', uid: claims.uid }, error_message: 'ID_TOKEN_REVOKED (HTTP 401): The user\'s sessions were revoked after this token was issued.' }
      }
    }
    const { claims: all, ...rest } = claims
    const custom: Record<string, any> = {}
    for (const [k, v] of Object.entries(all)) if (!['iss', 'aud', 'auth_time', 'user_id', 'sub', 'iat', 'exp', 'email', 'email_verified', 'firebase', 'name', 'picture', 'phone_number'].includes(k)) custom[k] = v
    return { status: 200, data: { valid: true, ...rest, name: all.name ?? null, custom_claims: custom } }
  } catch (error: any) {
    if (error?.code === 'INVALID_ID_TOKEN' || error?.code === 'ID_TOKEN_EXPIRED') {
      return { status: 401, data: { valid: false, reason: error.code === 'ID_TOKEN_EXPIRED' ? 'expired' : 'invalid' }, error_message: `${error.code} (HTTP 401): ${error.message}` }
    }
    throw error
  }
}

const customToken: Op = async (ctx, values) => {
  const claims = jsonIn(values.developer_claims, 'developer_claims')
  const token = createCustomToken(ctx.authCfg.service_account_json, required(values, 'uid'), claims, Math.floor((ctx.now?.() ?? new Date()).getTime() / 1000))
  return { status: 200, data: { custom_token: token, uid: txt(values.uid), expires_in_seconds: 3600 }, redact: true, redactKeys: ['custom_token'] }
}

export const AUTH_OPS: Record<string, Op> = {
  auth_get_user: getUser,
  auth_get_users: getUsers,
  auth_list_users: listUsers,
  auth_create_user: createUser,
  auth_update_user: updateUser,
  auth_disable_user: setDisabled(true),
  auth_enable_user: setDisabled(false),
  auth_delete_user: deleteUser,
  auth_delete_users: deleteUsers,
  auth_set_claims: setClaims,
  auth_revoke_tokens: revokeTokens,
  auth_email_link: emailLink,
  auth_verify_id_token: verifyIdToken,
  auth_custom_token: customToken,
}
