/* eslint-disable @typescript-eslint/no-explicit-any -- FCM JSON is free-form */
import { api, bad, fail, isSet, jsonIn, listIn, project, truthy, txt, type FbCtx, type Op } from './common'

/**
 * Firebase Cloud Messaging (HTTP v1): send a notification / data message to
 * a device token, a topic or a topic condition (validate_only = dry run),
 * send one message to many tokens, and subscribe / unsubscribe tokens to
 * topics (Instance ID batch API). Role: roles/firebasecloudmessaging.admin
 * (Firebase Cloud Messaging API Admin).
 */

export const MAX_MULTICAST = 500
const TOPIC = /^[a-zA-Z0-9-_.~%]{1,900}$/

function topicName(raw: string): string {
  const t = raw.replace(/^\/topics\//, '')
  if (!TOPIC.test(t)) bad(`"${raw}" is not a valid topic name (letters, digits and -_.~% only).`)
  return t
}

/** data values must be strings in FCM: numbers / booleans become text, objects JSON. */
export function stringData(data: unknown): Record<string, string> | undefined {
  if (data === undefined || data === null || data === '') return undefined
  if (typeof data !== 'object' || Array.isArray(data)) bad('data must be an object of key: value.')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (['from', 'notification', 'message_type'].includes(k) || /^(google|gcm)/.test(k)) bad(`data key "${k}" is reserved by FCM.`)
    if (v === undefined || v === null) continue
    out[k] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v)
  }
  return out
}

/**
 * Inputs → an FCM v1 message. Exactly one target (token, topic,
 * condition). title / body / image make the notification; platform
 * overrides (android_json, apns_json, webpush_json) pass through.
 */
export function buildFcmMessage(values: Record<string, any>, target?: { token?: string }): Record<string, any> {
  const targets = {
    token: target?.token ?? (isSet(values.token) ? txt(values.token) : undefined),
    topic: isSet(values.topic) ? topicName(txt(values.topic)) : undefined,
    condition: isSet(values.condition) ? txt(values.condition) : undefined,
  }
  const set = Object.entries(targets).filter(([, v]) => v)
  if (set.length !== 1) bad('Give exactly one of token, topic or condition.', 'MISSING_INPUT')
  const message: Record<string, any> = { [set[0][0]]: set[0][1] }
  const notification: Record<string, string> = {}
  if (isSet(values.title)) notification.title = txt(values.title)
  if (isSet(values.body)) notification.body = txt(values.body)
  if (isSet(values.image_url)) notification.image = txt(values.image_url)
  if (Object.keys(notification).length) message.notification = notification
  const data = stringData(jsonIn(values.data, 'data'))
  if (data && Object.keys(data).length) message.data = data
  const android = jsonIn(values.android_json, 'android_json')
  const apns = jsonIn(values.apns_json, 'apns_json')
  const webpush = jsonIn(values.webpush_json, 'webpush_json')
  if (android) message.android = android
  if (apns) message.apns = apns
  if (webpush) message.webpush = webpush
  if (isSet(values.click_action_url)) message.webpush = { ...(message.webpush ?? {}), fcm_options: { ...(message.webpush?.fcm_options ?? {}), link: txt(values.click_action_url) } }
  if (isSet(values.analytics_label)) message.fcm_options = { analytics_label: txt(values.analytics_label) }
  if (!message.notification && !message.data && !android && !apns && !webpush) bad('The message is empty: give a title / body or data.', 'MISSING_INPUT')
  return message
}

const sendUrl = (ctx: FbCtx, values: Record<string, any>) => `${api(ctx, 'fcm')}/v1/projects/${encodeURIComponent(project(ctx, values))}/messages:send`

function fcmHint(res: { status: number; data: any }): string | undefined {
  const text = JSON.stringify(res.data ?? '')
  if (/UNREGISTERED/.test(text)) return 'The device token is no longer registered (app uninstalled or token rotated): remove it from your records.'
  if (/SENDER_ID_MISMATCH/.test(text)) return 'The token belongs to another Firebase project.'
  if (res.status === 403) return 'Grant the service account roles/firebasecloudmessaging.admin and enable the Firebase Cloud Messaging API.'
  return undefined
}

const send: Op = async (ctx, values) => {
  const message = buildFcmMessage(values)
  const res = await ctx.client.request('POST', sendUrl(ctx, values), { message, ...(truthy(values.dry_run) ? { validate_only: true } : {}) })
  if (res.status >= 400) return fail(res, fcmHint(res))
  return { status: 200, data: { message_id: res.data?.name ?? null, dry_run: truthy(values.dry_run) } }
}

/** One message to up to 500 tokens (one send per token, 10 at a time, as the Admin SDK does). */
const sendEach: Op = async (ctx, values) => {
  const tokens = [...new Set(listIn(values.tokens))]
  if (!tokens.length) bad('tokens needs at least one device token.', 'MISSING_INPUT')
  if (tokens.length > MAX_MULTICAST) bad(`Send to Many Devices takes at most ${MAX_MULTICAST} tokens per call.`)
  const base = { ...values, token: undefined, topic: undefined, condition: undefined }
  buildFcmMessage(base, { token: tokens[0] }) // validate once before sending any
  const results: Array<{ token: string; success: boolean; message_id?: string; error?: string; unregistered?: boolean }> = new Array(tokens.length)
  let next = 0
  let denied = false
  const worker = async () => {
    while (next < tokens.length && !denied) {
      const i = next++
      if (ctx.client.remainingMs() < 1_500) { results[i] = { token: tokens[i], success: false, error: 'Not sent: the call ran out of time' }; continue }
      const res = await ctx.client.request('POST', sendUrl(ctx, values), { message: buildFcmMessage(base, { token: tokens[i] }), ...(truthy(values.dry_run) ? { validate_only: true } : {}) })
      if (res.status < 400) results[i] = { token: tokens[i], success: true, message_id: res.data?.name }
      else {
        const text = JSON.stringify(res.data ?? '')
        results[i] = { token: tokens[i], success: false, error: String(res.data?.error?.message ?? `HTTP ${res.status}`).slice(0, 300), ...(/UNREGISTERED|registration-token-not-registered/.test(text) || res.status === 404 ? { unregistered: true } : {}) }
        if (res.status === 401 || res.status === 403) denied = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(10, tokens.length) }, worker))
  const filled = results.map((r, i) => r ?? { token: tokens[i], success: false, error: 'Not sent: permission denied for an earlier send' })
  const success = filled.filter((r) => r.success).length
  const failed = filled.filter((r) => !r.success)
  if (denied && !success) {
    return { status: 403, data: { results: filled }, error_message: 'PERMISSION_DENIED (HTTP 403): FCM refused the sends. Grant the service account roles/firebasecloudmessaging.admin.' }
  }
  return {
    status: 200,
    data: {
      success_count: success,
      failure_count: failed.length,
      unregistered_tokens: filled.filter((r) => r.unregistered).map((r) => r.token),
      results: filled,
      dry_run: truthy(values.dry_run),
    },
  }
}

const topicMembership = (add: boolean): Op => async (ctx, values) => {
  const topic = topicName(txt(values.topic) || bad('Input "topic" is required.', 'MISSING_INPUT'))
  const tokens = [...new Set(listIn(values.tokens))]
  if (!tokens.length) bad('tokens needs at least one device token.', 'MISSING_INPUT')
  if (tokens.length > 1000) bad('Topic subscriptions take at most 1000 tokens per call.')
  const res = await ctx.client.request('POST', `${api(ctx, 'iid')}/iid/v1:${add ? 'batchAdd' : 'batchRemove'}`, { to: `/topics/${topic}`, registration_tokens: tokens }, { headers: { access_token_auth: 'true' } })
  if (res.status >= 400) return fail(res, res.status === 403 ? 'Grant the service account roles/firebasecloudmessaging.admin.' : undefined)
  const errors = (res.data?.results ?? []).map((r: any, i: number) => (r?.error ? { token: tokens[i], error: r.error } : null)).filter(Boolean)
  return { status: 200, data: { topic, success_count: tokens.length - errors.length, failure_count: errors.length, errors } }
}

export const MESSAGING_OPS: Record<string, Op> = {
  fcm_send: send,
  fcm_send_each: sendEach,
  fcm_subscribe: topicMembership(true),
  fcm_unsubscribe: topicMembership(false),
}
