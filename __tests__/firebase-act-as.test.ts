/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and test doubles are free-form */
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
vi.mock('google-auth-library', () => ({
  JWT: class {
    constructor(public opts: any) {}
    async authorize() { return { access_token: 'ya29.fake-firebase-token', expiry_date: Date.now() + 3_600_000 } }
    async fetchIdToken() { return 'eyJhbGciOiJSUzI1NiJ9.e30.sig' }
  },
}))

import { getConnectorDefinition } from '@/lib/connectors/registry'
import { executeFirebaseReference } from '@/lib/connectors/firebase/executor'
import { _resetActingCache, actAsMode, actingDeps, classifyLookup, effectiveActAsMode, MATCH_TTL_MS, MISS_TTL_MS } from '@/lib/connectors/firebase/acting'
import { ACT_AS_STEP, probeFirebase } from '@/lib/connectors/firebase/probe'
import { FIREBASE_REFERENCE_TEMPLATES } from '@/lib/connectors/firebase/templates'
import { clearGcpTokenCache } from '@/lib/connectors/gcp/auth'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'
import { fixedInputNames, UNTRUSTED_INPUTS } from '@/lib/integrations/identity-trust'
import { untrustedInputNames } from '@/lib/reference-executor'
import { runActorUserId } from '@/lib/workflow-initiator'
import { _resetVerifiedEmailCache, verifiedEmailDeps } from '@/lib/identity/verified-email'
import { FIREBASE_CONNECTOR_PAGE } from '@/lib/docs/content/connector-firebase'
import type { FbActor } from '@/lib/connectors/firebase/ops/common'

/**
 * Firebase "Act as": a fixed uid, the signed-in person matched by email, or
 * the person with the fixed uid as fallback — the matching rules, the
 * override precedence (as_uid → as_user → connector), refusing identity
 * inputs from people who may not choose one, caching, the audit fields and
 * the connection test. Every Google answer is mocked.
 */

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA = JSON.stringify({ type: 'service_account', project_id: 'demo-fb', client_email: 'fb-bot@demo-fb.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
const TENANT = '00000000-0000-4000-8000-000000000001'
const LOOKUP = 'https://identitytoolkit.googleapis.com/v1/projects/demo-fb/accounts:lookup'
const def = getConnectorDefinition('firebase')!

const ALICE: FbActor = { userId: 'ut-alice', email: 'alice@example.com', emailVerified: true }
const fbUser = (over: Record<string, any> = {}) => ({ localId: 'fb-alice', email: 'alice@example.com', emailVerified: true, disabled: false, ...over })

interface Call { url: string; body: any; headers: Record<string, string> }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A Google double: lookup answers `users`; sign-in echoes the uid it was given; the function returns its caller's token. */
function google(users: any[] | (() => Response)) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v)
    let body: any = init.body
    if (typeof body === 'string' && body) { try { body = JSON.parse(body) } catch { /* text */ } }
    const url = String(input)
    calls.push({ url, body, headers })
    if (url.startsWith(LOOKUP)) return typeof users === 'function' ? users() : json(users.length ? { users } : {})
    if (url.includes('signInWithCustomToken')) {
      const uid = JSON.parse(Buffer.from(String(body.token).split('.')[1], 'base64url').toString()).uid
      return json({ idToken: `id-token-for-${uid}`, expiresIn: '3600' })
    }
    return json({ result: { ok: 1 } })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const signedInAs = (calls: Call[]) => calls.filter((c) => c.url.includes('signInWithCustomToken')).map((c) => JSON.parse(Buffer.from(String(c.body.token).split('.')[1], 'base64url').toString()).uid)
const lookups = (calls: Call[]) => calls.filter((c) => c.url.startsWith(LOOKUP))
const functionCalls = (calls: Call[]) => calls.filter((c) => c.url.includes('cloudfunctions.net'))

async function call(opts: { mode?: string; fixedUid?: string; actor?: FbActor | null; values?: Record<string, any>; users?: any[] | (() => Response); untrusted?: string[]; op?: string }) {
  const g = google(opts.users ?? [])
  const config: Record<string, any> = { project_id: 'demo-fb', database_id: '(default)', web_api_key: 'AIzaFAKE', default_function_uid: opts.fixedUid ?? 'admin-uid' }
  if (opts.mode) config.function_act_as = opts.mode
  const op = opts.op ?? 'fn_call'
  const result = await executeFirebaseReference({
    integrationConfig: def.buildIntegrationConfig(config, { service_account_json: SA }), reqConfig: {}, method: 'POST', rawPathTemplate: `/_firebase/${op}`, rawBodyTemplate: '',
    values: { function_name: 'adminLedger', ...(opts.values ?? {}) }, queryParams: {}, timeout: 30_000, tenantId: TENANT, integrationId: '11111111-1111-4111-8111-111111111111',
    fetchImpl: g.fetchImpl, appUrl: 'https://ut.example.com',
    actor: opts.actor === undefined ? ALICE : opts.actor,
    untrustedInputs: opts.untrusted ? new Set(opts.untrusted) : undefined,
  })
  return { result, calls: g.calls }
}

const code = (r: { result: any }) => r.result.data?.error?.code

let clock = 1_000_000
beforeEach(() => {
  clearGcpTokenCache()
  clearMintedTokenCache()
  _resetActingCache()
  _resetVerifiedEmailCache()
  clock = 1_000_000
  actingDeps.now = () => clock
})
afterEach(() => { actingDeps.now = () => Date.now() })

// ─── Connector setting ───────────────────────────────────────────────────

describe('connector setting', () => {
  it('offers Act as (fixed default) beside the uid field; old configs and unknown values mean fixed', () => {
    const fields = def.fields.map((f) => f.key)
    expect(fields.indexOf('function_act_as')).toBe(fields.indexOf('default_function_uid') - 1)
    const field = def.fields.find((f) => f.key === 'function_act_as')!
    expect(field.defaultValue).toBe('fixed')
    expect(field.options?.map((o) => o.value)).toEqual(['fixed', 'email_match', 'email_match_or_fixed'])
    expect(def.fields.find((f) => f.key === 'default_function_uid')?.visibleWhen).toEqual({ field: 'function_act_as', notEquals: 'email_match' })
    expect(def.buildIntegrationConfig({ project_id: 'p' }, { service_account_json: SA }).auth_config.function_act_as).toBe('fixed')
    expect(def.buildIntegrationConfig({ project_id: 'p', function_act_as: 'email_match' }, { service_account_json: SA }).auth_config.function_act_as).toBe('email_match')
    expect(def.buildIntegrationConfig({ project_id: 'p', function_act_as: 'root' }, { service_account_json: SA }).auth_config.function_act_as).toBe('fixed')
    expect(actAsMode({})).toBe('fixed')
    expect(actAsMode({ function_act_as: 'nonsense' })).toBe('fixed')
  })

  it('templates take as_user and return as_user; the docs page explains the modes', () => {
    for (const key of ['call_function', 'call_function_read', 'call_http_function']) {
      const t = FIREBASE_REFERENCE_TEMPLATES.find((x) => x.key === key)!
      expect(t.inputs.map((i) => i.name), key).toContain('as_user')
      expect(t.outputs.map((o) => o.name), key).toEqual(expect.arrayContaining(['as_uid', 'as_user']))
    }
    for (const text of ['NO_SIGNED_IN_USER', 'FIREBASE_USER_NOT_FOUND', 'FIREBASE_EMAIL_UNVERIFIED', 'FIREBASE_USER_DISABLED', 'USERTASKS_EMAIL_UNVERIFIED', 'The signed-in person, else the fixed uid']) {
      expect(FIREBASE_CONNECTOR_PAGE.body).toContain(text)
    }
  })
})

// ─── Mode resolution ─────────────────────────────────────────────────────

describe('mode resolution', () => {
  it('fixed: the connector uid, no lookup, whoever is signed in', async () => {
    for (const mode of [undefined, 'fixed']) {
      const r = await call({ mode, users: [fbUser()] })
      expect(lookups(r.calls)).toHaveLength(0)
      expect(signedInAs(r.calls)).toEqual(['admin-uid'])
      expect(r.result.data).toMatchObject({ ok: true, as_uid: 'admin-uid', as_user: 'fixed' })
      clearMintedTokenCache()
    }
    const webhook = await call({ mode: 'fixed', actor: null })
    expect(webhook.result.data).toMatchObject({ ok: true, as_uid: 'admin-uid', as_user: 'fixed' })
  })

  it('email_match: a single verified, enabled match is the uid; the lookup is admin, by email', async () => {
    const r = await call({ mode: 'email_match', users: [fbUser()] })
    expect(lookups(r.calls)).toHaveLength(1)
    expect(lookups(r.calls)[0].body).toEqual({ email: ['alice@example.com'] })
    expect(lookups(r.calls)[0].headers.authorization).toBe('Bearer ya29.fake-firebase-token')
    expect(signedInAs(r.calls)).toEqual(['fb-alice'])
    expect(functionCalls(r.calls)[0].headers.authorization).toBe('Bearer id-token-for-fb-alice')
    expect(r.result.data).toMatchObject({ ok: true, auth: 'user', as_uid: 'fb-alice', as_user: 'signed_in' })
  })

  it('emails compare trimmed and case-insensitively', async () => {
    const r = await call({ mode: 'email_match', actor: { ...ALICE, email: '  Alice@Example.COM ' }, users: [fbUser({ email: 'ALICE@example.com' })] })
    expect(lookups(r.calls)[0].body).toEqual({ email: ['alice@example.com'] })
    expect(r.result.data).toMatchObject({ as_uid: 'fb-alice', as_user: 'signed_in' })
  })

  it('no match: email_match fails FIREBASE_USER_NOT_FOUND; email_match_or_fixed uses the fixed uid', async () => {
    const strict = await call({ mode: 'email_match', users: [] })
    expect(code(strict)).toBe('FIREBASE_USER_NOT_FOUND')
    expect(strict.result.status).toBe(403)
    expect(functionCalls(strict.calls)).toHaveLength(0)
    const fallback = await call({ mode: 'email_match_or_fixed', users: [] })
    expect(signedInAs(fallback.calls)).toEqual(['admin-uid'])
    expect(fallback.result.data).toMatchObject({ ok: true, as_uid: 'admin-uid', as_user: 'fixed' })
    // A lookup answering EMAIL_NOT_FOUND is a miss too.
    const notFound = await call({ mode: 'email_match_or_fixed', actor: { ...ALICE, email: 'bob@example.com' }, users: () => json({ error: { message: 'EMAIL_NOT_FOUND' } }, 400) })
    expect(notFound.result.data).toMatchObject({ as_uid: 'admin-uid', as_user: 'fixed' })
  })

  it('a match whose email the Firebase user found by another address is not a match', async () => {
    const r = await call({ mode: 'email_match', users: [fbUser({ email: 'alice@other.example' })] })
    expect(code(r)).toBe('FIREBASE_USER_NOT_FOUND')
  })

  for (const mode of ['email_match', 'email_match_or_fixed']) {
    it(`${mode}: unverified / disabled / ambiguous matches fail closed (never the fixed uid)`, async () => {
      const cases: Array<[Record<string, any>, any[], string]> = [
        [{ actor: { ...ALICE, emailVerified: false } }, [fbUser()], 'USERTASKS_EMAIL_UNVERIFIED'],
        [{ actor: { ...ALICE, email: null } }, [fbUser()], 'USERTASKS_EMAIL_UNVERIFIED'],
        [{}, [fbUser({ emailVerified: false })], 'FIREBASE_EMAIL_UNVERIFIED'],
        [{}, [fbUser({ disabled: true })], 'FIREBASE_USER_DISABLED'],
        [{}, [fbUser(), fbUser({ localId: 'fb-alice-2' })], 'FIREBASE_USER_AMBIGUOUS'],
      ]
      for (const [extra, users, expected] of cases) {
        _resetActingCache()
        const r = await call({ mode, users, ...extra })
        expect(code(r), expected).toBe(expected)
        expect(signedInAs(r.calls), expected).toEqual([])
        expect(functionCalls(r.calls), expected).toHaveLength(0)
      }
      // An unverified UserTasks address is refused before anything is looked up.
      const unverified = await call({ mode, actor: { ...ALICE, emailVerified: false }, users: [fbUser()] })
      expect(lookups(unverified.calls)).toHaveLength(0)
    })
  }

  it('no person (webhook / schedule): email_match fails NO_SIGNED_IN_USER; email_match_or_fixed uses the fixed uid', async () => {
    const strict = await call({ mode: 'email_match', actor: null, users: [fbUser()] })
    expect(code(strict)).toBe('NO_SIGNED_IN_USER')
    expect(strict.result.status).toBe(401)
    expect(strict.calls).toHaveLength(0)
    const fallback = await call({ mode: 'email_match_or_fixed', actor: null, users: [fbUser()] })
    expect(lookups(fallback.calls)).toHaveLength(0)
    expect(fallback.result.data).toMatchObject({ ok: true, as_uid: 'admin-uid', as_user: 'fixed' })
  })

  it('a lookup the service account may not make names the role', async () => {
    const r = await call({ mode: 'email_match', users: () => json({ error: { code: 403, message: 'PERMISSION_DENIED' } }, 403) })
    expect(code(r)).toBe('FIREBASE_LOOKUP_FAILED')
    expect(r.result.error_message).toMatch(/roles\/firebaseauth\.viewer/)
  })

  it('the actor is resolved lazily and only for Cloud Functions calls', async () => {
    const actor = vi.fn(async () => ALICE)
    const g = google([fbUser()])
    const base = { integrationConfig: def.buildIntegrationConfig({ project_id: 'demo-fb', function_act_as: 'email_match', web_api_key: 'AIzaFAKE' }, { service_account_json: SA }), reqConfig: {}, method: 'GET', rawBodyTemplate: '', queryParams: {}, timeout: 30_000, tenantId: TENANT, fetchImpl: g.fetchImpl, appUrl: 'x', actor }
    await executeFirebaseReference({ ...base, rawPathTemplate: '/_firebase/fs_get', values: { document_path: 'a/b', missing_ok: true } })
    expect(actor).not.toHaveBeenCalled()
    await executeFirebaseReference({ ...base, rawPathTemplate: '/_firebase/fn_call_read', values: { function_name: 'adminLedger' } })
    expect(actor).toHaveBeenCalledTimes(1)
  })

  it('classifyLookup ignores users without a uid', () => {
    expect(classifyLookup([{ email: 'alice@example.com', emailVerified: true }], 'alice@example.com')).toEqual({ kind: 'none' })
  })
})

// ─── Override precedence ─────────────────────────────────────────────────

describe('override precedence: as_uid → as_user → connector', () => {
  it('as_uid wins over as_user and the connector mode', async () => {
    const r = await call({ mode: 'email_match', values: { as_uid: 'explicit-uid', as_user: 'signed_in' }, users: [fbUser()] })
    expect(lookups(r.calls)).toHaveLength(0)
    expect(r.result.data).toMatchObject({ as_uid: 'explicit-uid', as_user: 'fixed' })
  })

  it('as_user "fixed" on an email_match connector uses the fixed uid', async () => {
    const r = await call({ mode: 'email_match', values: { as_user: 'fixed' }, users: [fbUser()] })
    expect(lookups(r.calls)).toHaveLength(0)
    expect(r.result.data).toMatchObject({ as_uid: 'admin-uid', as_user: 'fixed' })
  })

  it('as_user "signed_in" on a fixed connector matches the person (strict unless the connector falls back)', async () => {
    const r = await call({ mode: 'fixed', values: { as_user: 'signed_in' }, users: [fbUser()] })
    expect(r.result.data).toMatchObject({ as_uid: 'fb-alice', as_user: 'signed_in' })
    const strict = await call({ mode: 'fixed', values: { as_user: 'signed_in' }, actor: null })
    expect(code(strict)).toBe('NO_SIGNED_IN_USER')
    expect(effectiveActAsMode({ function_act_as: 'email_match_or_fixed' }, { as_user: 'signed_in' })).toBe('email_match_or_fixed')
    expect(effectiveActAsMode({ function_act_as: 'fixed' }, { as_user: 'signed_in' })).toBe('email_match')
    expect(effectiveActAsMode({ function_act_as: 'email_match' }, {})).toBe('email_match')
  })

  it('a bad as_user is an input error', async () => {
    const r = await call({ values: { as_user: 'admin' } })
    expect(code(r)).toBe('INVALID_INPUT')
  })

  it('an email_match connector calls as a user without auth or Act as uid set', async () => {
    const r = await call({ mode: 'email_match', fixedUid: '', users: [fbUser()] })
    expect(r.result.data).toMatchObject({ auth: 'user', as_uid: 'fb-alice' })
  })
})

// ─── Who may choose the identity ─────────────────────────────────────────

describe('identity inputs from people who may not choose one', () => {
  it('as_uid from an untrusted caller is refused before anything is sent', async () => {
    const r = await call({ mode: 'fixed', values: { as_uid: 'someone-else' }, untrusted: ['as_uid'] })
    expect(code(r)).toBe('AS_UID_NOT_ALLOWED')
    expect(r.result.status).toBe(403)
    expect(r.calls).toHaveLength(0)
  })

  it('as_user "fixed" is refused, "signed_in" allowed; auth service_account refused', async () => {
    expect(code(await call({ mode: 'email_match', values: { as_user: 'fixed' }, untrusted: ['as_user'] }))).toBe('AS_USER_NOT_ALLOWED')
    const ok = await call({ mode: 'email_match_or_fixed', values: { as_user: 'signed_in' }, untrusted: ['as_user'], users: [fbUser()] })
    expect(ok.result.data).toMatchObject({ as_uid: 'fb-alice', as_user: 'signed_in' })
    expect(code(await call({ values: { auth: 'service_account' }, untrusted: ['auth'] }))).toBe('AUTH_NOT_ALLOWED')
  })

  it('a designer-saved as_uid (trusted) still works', async () => {
    const r = await call({ values: { as_uid: 'saved-uid' }, untrusted: ['data'] })
    expect(r.result.data).toMatchObject({ as_uid: 'saved-uid' })
  })

  it('the actor never comes from inputs: actor-shaped values do nothing', async () => {
    const r = await call({ mode: 'email_match', actor: null, users: [fbUser()], values: { actor: { userId: 'ut-alice', email: 'alice@example.com', emailVerified: true }, email: 'alice@example.com', usertasks_user_id: 'ut-alice', _actor: 'ut-alice' } })
    expect(code(r)).toBe('NO_SIGNED_IN_USER')
    expect(r.calls).toHaveLength(0)
  })

  it('untrustedInputNames: caller-supplied, non-empty values outside fixed', () => {
    expect([...untrustedInputNames({ as_uid: 'x', as_user: '', data: '{}', function_name: 'f' }, { fixed: ['function_name'] })].sort()).toEqual(['as_uid', 'data'])
    expect(untrustedInputNames({ as_uid: 'x' }, undefined).size).toBe(0)
    expect([...untrustedInputNames({ as_uid: 'x' }, UNTRUSTED_INPUTS)]).toEqual(['as_uid'])
  })

  it('fixedInputNames: only saved values without a template the person fills', () => {
    const viewer = /^\{\{\s*(me_id|me_email)\s*\}\}$/
    expect(fixedInputNames({ as_uid: 'admin', who: '{{event.row.uid}}', me: '{{me_id}}', mixed: 'u-{{filter:x}}', bound: { filter: 'x' } as any }, viewer)).toEqual(['as_uid', 'me'])
    expect(fixedInputNames({ as_uid: 'admin', me: '{{me_id}}' })).toEqual(['as_uid'])
    expect(fixedInputNames(null)).toEqual([])
  })
})

// ─── Caching ─────────────────────────────────────────────────────────────

describe('email → uid cache', () => {
  it('a match is reused for ~5 minutes, then looked up again', async () => {
    const first = await call({ mode: 'email_match', users: [fbUser()] })
    expect(lookups(first.calls)).toHaveLength(1)
    clock += MATCH_TTL_MS - 1_000
    const second = await call({ mode: 'email_match', users: [fbUser()] })
    expect(lookups(second.calls)).toHaveLength(0)
    expect(second.result.data).toMatchObject({ as_uid: 'fb-alice' })
    clock += 2_000
    const third = await call({ mode: 'email_match', users: [fbUser()] })
    expect(lookups(third.calls)).toHaveLength(1)
  })

  it('a miss is reused for ~1 minute', async () => {
    await call({ mode: 'email_match_or_fixed', users: [] })
    clock += MISS_TTL_MS - 1_000
    const again = await call({ mode: 'email_match_or_fixed', users: [fbUser()] })
    expect(lookups(again.calls)).toHaveLength(0)
    expect(again.result.data).toMatchObject({ as_uid: 'admin-uid', as_user: 'fixed' })
    clock += 2_000
    const later = await call({ mode: 'email_match_or_fixed', users: [fbUser()] })
    expect(lookups(later.calls)).toHaveLength(1)
    expect(later.result.data).toMatchObject({ as_uid: 'fb-alice', as_user: 'signed_in' })
  })

  it('is per workspace and connector', async () => {
    await call({ mode: 'email_match', users: [fbUser()] })
    const g = google([fbUser({ localId: 'fb-alice-other-project' })])
    const other = await executeFirebaseReference({
      integrationConfig: def.buildIntegrationConfig({ project_id: 'demo-fb', function_act_as: 'email_match', web_api_key: 'AIzaFAKE' }, { service_account_json: SA }), reqConfig: {}, method: 'POST', rawPathTemplate: '/_firebase/fn_call', rawBodyTemplate: '',
      values: { function_name: 'adminLedger' }, queryParams: {}, timeout: 30_000, tenantId: '00000000-0000-4000-8000-000000000002', integrationId: '22222222-2222-4222-8222-222222222222', fetchImpl: g.fetchImpl, appUrl: 'x', actor: ALICE,
    })
    expect(lookups(g.calls)).toHaveLength(1)
    expect(other.data).toMatchObject({ as_uid: 'fb-alice-other-project' })
  })
})

// ─── Audit ───────────────────────────────────────────────────────────────

describe('audit fields', () => {
  it('the result carries the UserTasks person and the Firebase uid acted as — never a token', async () => {
    const r = await call({ mode: 'email_match', users: [fbUser()] })
    expect(r.result.acting).toEqual({ usertasks_user_id: 'ut-alice', firebase_uid: 'fb-alice', as_user: 'signed_in', mode: 'email_match' })
    const fixed = await call({ mode: 'fixed', actor: null })
    expect(fixed.result.acting).toEqual({ usertasks_user_id: null, firebase_uid: 'admin-uid', as_user: 'fixed', mode: 'fixed' })
    _resetActingCache()
    const failed = await call({ mode: 'email_match', users: [] })
    expect(failed.result.acting).toMatchObject({ usertasks_user_id: 'ut-alice', firebase_uid: null, as_user: 'signed_in' })
    expect(JSON.stringify([r.result.acting, fixed.result.acting])).not.toMatch(/token/i)
  })

  it('reference-executor logs _acting in the call log request body, and keeps it out of what callers get', async () => {
    const template = FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === 'call_function')!
    const built = def.buildIntegrationConfig({ project_id: 'demo-fb', function_act_as: 'email_match', web_api_key: 'AIzaFAKE' }, { service_account_json: SA })
    const inserts: any[] = []
    const reference = {
      id: 'ref-1', tenant_id: TENANT, integration_id: 'int-1', name: 'Firebase: Call',
      inputs: template.inputs.map((i) => ({ ...i, id: i.name, default_value: i.name === 'function_name' ? 'adminLedger' : i.defaultValue ?? '' })), outputs: template.outputs,
      request_config: { method: 'POST', path_template: template.pathTemplate, body_template: '', headers: {}, typed_placeholders: true, risk: template.risk },
      integration: { id: 'int-1', tenant_id: TENANT, name: 'Firebase', type: 'firebase', config: built },
    }
    const builder = (table: string) => {
      const b: any = {
        select: () => b, eq: () => b, in: () => b, maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({ data: table === 'integration_references' ? reference : null, error: null }),
        insert: async (row: any) => { if (table === 'integration_call_logs') inserts.push(row); return { error: null } },
      }
      return b
    }
    const g = google([fbUser()])
    vi.stubGlobal('fetch', g.fetchImpl)
    const load = verifiedEmailDeps.load
    verifiedEmailDeps.load = async (id: string) => (id === 'ut-alice' ? { email: 'alice@example.com', verified: true } : null)
    try {
      const { executeReference } = await import('@/lib/reference-executor')
      const result = await executeReference({ supabase: { from: builder } as any, referenceId: 'ref-1', inputValues: { data: '{"a":1}' }, expectedTenantId: TENANT, actor: { userId: 'ut-alice' } })
      expect(result.data).toMatchObject({ ok: true, as_uid: 'fb-alice', as_user: 'signed_in' })
      expect((result.log as any)?.acting).toBeUndefined()
      await vi.waitFor(() => expect(inserts).toHaveLength(1))
      expect(inserts[0].request_body._acting).toEqual({ usertasks_user_id: 'ut-alice', firebase_uid: 'fb-alice', as_user: 'signed_in', mode: 'email_match' })
      expect(JSON.stringify(inserts[0])).not.toContain('id-token-for')

      // An app viewer's as_uid (inputTrust without it in fixed) is refused, and logged with the person.
      inserts.length = 0
      const refused = await executeReference({ supabase: { from: builder } as any, referenceId: 'ref-1', inputValues: { as_uid: 'admin-uid' }, expectedTenantId: TENANT, actor: { userId: 'ut-alice' }, inputTrust: { fixed: [] } })
      expect(refused.status).toBe(403)
      expect(refused.data.error.code).toBe('AS_UID_NOT_ALLOWED')
      await vi.waitFor(() => expect(inserts).toHaveLength(1))
      expect(inserts[0].request_body._acting).toEqual({ usertasks_user_id: 'ut-alice' })
    } finally {
      verifiedEmailDeps.load = load
      vi.unstubAllGlobals()
    }
  })
})

// ─── Workflows: who is the signed-in person ─────────────────────────────

describe('runActorUserId (workflow runs)', () => {
  it('the completer of the task that resumed the run, else the initiator; nobody for person-less starts', () => {
    expect(runActorUserId({ workflow_initiator_user_id: 'starter' }, { status: 'completed', actioned_by: 'completer' })).toBe('completer')
    expect(runActorUserId({ workflow_initiator_user_id: 'starter' }, { status: 'pending', actioned_by: 'x' })).toBe('starter')
    expect(runActorUserId({ workflow_initiator_user_id: 'starter' }, null)).toBe('starter')
    // Webhook / schedule: started_by is the owner fallback, initiator empty → nobody.
    expect(runActorUserId({ workflow_initiator_user_id: '', workflow_started_by: 'owner', workflow_started_via: 'webhook' })).toBeNull()
    expect(runActorUserId({ workflow_started_by: 'owner', workflow_started_via: 'schedule' })).toBeNull()
    // Runs from before workflow_initiator_user_id: a person's start counts.
    expect(runActorUserId({ workflow_started_by: 'alice', workflow_started_via: 'ui' })).toBe('alice')
    // A task's submitted values are not the task row: a completed_by variable changes nothing.
    expect(runActorUserId({ workflow_initiator_user_id: '', completed_by: 'mallory', workflow_started_via: 'webhook' })).toBeNull()
  })
})

// ─── Connection test ─────────────────────────────────────────────────────

describe('connection test', () => {
  const probeFetch = (users: any[]) => vi.fn(async (input: any) => {
    const url = String(input)
    if (url.startsWith(LOOKUP)) return json(users.length ? { users } : {})
    return json({})
  }) as unknown as typeof fetch
  const cfg = (mode: string) => def.buildIntegrationConfig({ project_id: 'demo-fb', function_act_as: mode, services: 'firestore' }, { service_account_json: SA })

  it('reports whether the tester matches, without failing the test', async () => {
    const ok = await probeFirebase(cfg('email_match'), { tenantId: TENANT, fetchImpl: probeFetch([fbUser()]), actor: ALICE })
    expect(ok.ok).toBe(true)
    expect(ok.steps.find((s) => s.step === ACT_AS_STEP)).toMatchObject({ status: 'ok' })
    expect(ok.message).toMatch(/fb-alice/)
    _resetActingCache()
    const none = await probeFirebase(cfg('email_match'), { tenantId: TENANT, fetchImpl: probeFetch([]), actor: async () => ALICE })
    expect(none.ok).toBe(true)
    expect(none.steps.find((s) => s.step === ACT_AS_STEP)).toMatchObject({ status: 'skipped' })
    expect(none.message).toMatch(/FIREBASE_USER_NOT_FOUND/)
    _resetActingCache()
    const fallback = await probeFirebase(cfg('email_match_or_fixed'), { tenantId: TENANT, fetchImpl: probeFetch([]), actor: ALICE })
    expect(fallback.message).toMatch(/fixed uid/)
    const unverified = await probeFirebase(cfg('email_match'), { tenantId: TENANT, fetchImpl: probeFetch([fbUser()]), actor: { ...ALICE, emailVerified: false } })
    expect(unverified.ok).toBe(true)
    expect(unverified.message).toMatch(/USERTASKS_EMAIL_UNVERIFIED/)
  })

  it('a fixed connector has no Act as step', async () => {
    const fixed = await probeFirebase(cfg('fixed'), { tenantId: TENANT, fetchImpl: probeFetch([fbUser()]), actor: ALICE })
    expect(fixed.steps.map((s) => s.step)).not.toContain(ACT_AS_STEP)
  })
})

// ─── Who may choose the identity: direct runs ───────────────────────────

describe('mayChooseIdentity (MCP / REST / the in-app Agent)', () => {
  it('Manage references (and Edit on a restricted integration) only; never the Agent', async () => {
    const { mayChooseIdentity } = await import('@/lib/services/references')
    const base = { supabase: {} as any, tenantId: TENANT, actorId: 'u1', authKind: 'session', source: 'mcp' } as any
    expect(await mayChooseIdentity({ ...base, permissions: new Set(['integrations.test']) }, null)).toBe(false)
    expect(await mayChooseIdentity({ ...base, permissions: new Set(['integrations.test', 'integrations.manage_references']) }, null)).toBe(true)
    expect(await mayChooseIdentity({ ...base, permissions: new Set(['integrations.manage_references']), via: 'agent' }, null)).toBe(false)
    expect(await mayChooseIdentity({ ...base, permissions: null }, null)).toBe(true)
  })
})

describe('verifiedEmailOf', () => {
  it('caches per user for a minute and treats lookup failures as unknown', async () => {
    const { verifiedEmailOf } = await import('@/lib/identity/verified-email')
    const load = verifiedEmailDeps.load
    const now = verifiedEmailDeps.now
    let t = 0
    const loader = vi.fn(async (id: string) => (id === 'boom' ? Promise.reject(new Error('down')) : { email: `${id}@example.com`, verified: true }))
    verifiedEmailDeps.load = loader as any
    verifiedEmailDeps.now = () => t
    try {
      expect(await verifiedEmailOf('a')).toEqual({ email: 'a@example.com', verified: true })
      await verifiedEmailOf('a')
      expect(loader).toHaveBeenCalledTimes(1)
      t += 61_000
      await verifiedEmailOf('a')
      expect(loader).toHaveBeenCalledTimes(2)
      expect(await verifiedEmailOf('boom')).toBeNull()
      expect(await verifiedEmailOf('')).toBeNull()
    } finally {
      verifiedEmailDeps.load = load
      verifiedEmailDeps.now = now
    }
  })
})
