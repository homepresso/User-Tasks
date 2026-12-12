/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and connector config are free-form */
import { GcpAuthError, parseServiceAccount } from '../gcp/auth'
import { errorResult, GcpRequestError, type GcpClient, type GcpResponse } from '../gcp/client'
import { actAsMode, lookupFirebaseUserByEmail, normaliseEmail } from './acting'
import { assertDatabaseUrl, firebaseClient, firebaseSettings, type FirebaseSettings } from './auth'
import type { FbActor, FbCtx } from './ops/common'

/**
 * Connection test for the firebase connector, one step per service:
 *
 *   1. token        mint a token from the service-account key
 *   2. Firestore    list collection ids
 *   3. Auth         list one user
 *   4. Storage      read the bucket
 *   5. Realtime DB  read a path that does not exist
 *   6. Messaging    a dry-run send to a topic (nothing is delivered; skipped on a
 *                   read-only connector, whose hints name the viewer roles)
 *   7. Act as       with Act as "the signed-in person": whether the person
 *                   running the test matches a Firebase user by email —
 *                   reported (ok / skipped with the reason), never a failure
 *
 * The first failing step is named with the IAM role to grant (or the API to
 * enable). Services switched off in the connector's Services setting are
 * skipped; a Realtime Database / bucket that only exists as the guessed
 * default is reported as skipped with what to set, not as a failure.
 */

export type ProbeStepStatus = 'ok' | 'failed' | 'skipped'
export interface ProbeStep { step: string; status: ProbeStepStatus; detail: string }
export interface FirebaseProbeResult { ok: boolean; message: string; statusCode?: number; steps: ProbeStep[] }

export const ALL_SERVICES = ['firestore', 'auth', 'storage', 'rtdb', 'fcm'] as const
type Service = (typeof ALL_SERVICES)[number]

export function enabledServices(raw: unknown): Set<Service> {
  const list = String(raw ?? '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
  const chosen = list.filter((s): s is Service => (ALL_SERVICES as readonly string[]).includes(s))
  return new Set(chosen.length ? chosen : ALL_SERVICES)
}

const ROLE: Record<Service, string> = {
  firestore: 'roles/datastore.user (Cloud Datastore User)',
  auth: 'roles/firebaseauth.admin (Firebase Authentication Admin)',
  storage: 'roles/storage.objectAdmin (Storage Object Admin) on the bucket',
  rtdb: 'roles/firebasedatabase.admin (Firebase Realtime Database Admin)',
  fcm: 'roles/firebasecloudmessaging.admin (Firebase Cloud Messaging API Admin)',
}
const API: Record<Service, string> = {
  firestore: 'firestore.googleapis.com', auth: 'identitytoolkit.googleapis.com', storage: 'storage.googleapis.com',
  rtdb: 'firebasedatabase.googleapis.com', fcm: 'fcm.googleapis.com',
}
const LABEL: Record<Service, string> = { firestore: 'Firestore', auth: 'Authentication', storage: 'Cloud Storage', rtdb: 'Realtime Database', fcm: 'Cloud Messaging' }

const VIEWER_ROLE: Record<Service, string> = {
  firestore: 'roles/datastore.viewer (Cloud Datastore Viewer)',
  auth: 'roles/firebaseauth.viewer (Firebase Authentication Viewer)',
  storage: 'roles/storage.objectViewer (Storage Object Viewer) on the bucket',
  rtdb: 'roles/firebasedatabase.viewer (Firebase Realtime Database Viewer)',
  fcm: ROLE.fcm,
}

type Settings = FirebaseSettings & { readOnly?: boolean }
const roleFor = (service: Service, s: Settings) => (s.readOnly ? VIEWER_ROLE[service] : ROLE[service])

function explain(service: Service, res: GcpResponse, s: Settings): string {
  const e = errorResult(res)
  if (e.code === 'SERVICE_DISABLED') return `Enable the ${API[service]} API in the project (APIs & Services → Library). ${e.error_message}`
  if (res.status === 401 || res.status === 403) return `The service account is missing ${roleFor(service, s)}: grant it on the project. ${e.error_message}`
  return e.error_message
}

async function checkFirestore(client: GcpClient, s: Settings): Promise<ProbeStep> {
  const url = `${client.resolveBase('https://firestore.googleapis.com')}/v1/projects/${encodeURIComponent(s.projectId)}/databases/${encodeURIComponent(s.databaseId)}/documents:listCollectionIds`
  const res = await client.request('POST', url, { pageSize: 1 })
  if (res.status < 400) return { step: LABEL.firestore, status: 'ok', detail: `Listed collections in database ${s.databaseId}` }
  if (res.status === 404) return { step: LABEL.firestore, status: 'failed', detail: `Database ${s.databaseId} was not found in project ${s.projectId}: check Project ID and Database ID (Firebase console → Firestore). ${errorResult(res).error_message}` }
  return { step: LABEL.firestore, status: 'failed', detail: explain('firestore', res, s) }
}

async function checkAuth(client: GcpClient, s: Settings): Promise<ProbeStep> {
  const res = await client.request('GET', `${client.resolveBase('https://identitytoolkit.googleapis.com')}/v1/projects/${encodeURIComponent(s.projectId)}/accounts:batchGet?maxResults=1`)
  if (res.status < 400) return { step: LABEL.auth, status: 'ok', detail: 'Listed users' }
  if (/CONFIGURATION_NOT_FOUND/.test(JSON.stringify(res.data ?? ''))) return { step: LABEL.auth, status: 'skipped', detail: 'Firebase Authentication is not set up in this project (Firebase console → Authentication → Get started).' }
  return { step: LABEL.auth, status: 'failed', detail: explain('auth', res, s) }
}

async function checkStorage(client: GcpClient, s: Settings): Promise<ProbeStep> {
  const base = client.resolveBase('https://storage.googleapis.com')
  const read = (bucket: string) => client.request('GET', `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o?maxResults=1&fields=items(name)`)
  const res = await read(s.storageBucket)
  if (res.status < 400) return { step: LABEL.storage, status: 'ok', detail: `Listed files in ${s.storageBucket}` }
  if (res.status === 404 && s.storageBucketDefaulted && s.projectId) {
    const legacy = `${s.projectId}.appspot.com`
    const second = await read(legacy)
    if (second.status < 400) return { step: LABEL.storage, status: 'failed', detail: `The bucket is ${legacy}, not ${s.storageBucket}: set Storage bucket to ${legacy} on the connector.` }
    return { step: LABEL.storage, status: 'skipped', detail: `No default Storage bucket (${s.storageBucket}): set Storage bucket on the connector if the project uses Cloud Storage.` }
  }
  if (res.status === 404) return { step: LABEL.storage, status: 'failed', detail: `Bucket ${s.storageBucket} was not found: check Storage bucket (Firebase console → Storage shows gs://…).` }
  return { step: LABEL.storage, status: 'failed', detail: explain('storage', res, s) }
}

async function checkRtdb(client: GcpClient, s: Settings): Promise<ProbeStep> {
  let base: string
  try { base = assertDatabaseUrl(s.databaseUrl) } catch (error: any) { return { step: LABEL.rtdb, status: 'failed', detail: String(error?.message ?? error) } }
  const res = await client.request('GET', `${base}/usertasks-connection-test.json`)
  if (res.status < 400) return { step: LABEL.rtdb, status: 'ok', detail: `Read ${base}` }
  const text = JSON.stringify(res.data ?? '')
  if ((res.status === 404 || /not found|does not exist|Firebase error/i.test(text)) && s.databaseUrlDefaulted) {
    return { step: LABEL.rtdb, status: 'skipped', detail: `No Realtime Database at ${base}: set Database URL on the connector if the project uses one.` }
  }
  if (res.status === 401 || res.status === 403) return { step: LABEL.rtdb, status: 'failed', detail: `The service account is missing ${roleFor('rtdb', s)}, or the Database URL belongs to another project. ${typeof res.data?.error === 'string' ? res.data.error : ''}`.trim() }
  return { step: LABEL.rtdb, status: 'failed', detail: `Reading ${base} failed (HTTP ${res.status}): check Database URL.` }
}

async function checkFcm(client: GcpClient, s: Settings): Promise<ProbeStep> {
  const res = await client.request('POST', `${client.resolveBase('https://fcm.googleapis.com')}/v1/projects/${encodeURIComponent(s.projectId)}/messages:send`, {
    validate_only: true,
    message: { topic: 'usertasks-connection-test', data: { test: 'true' } },
  })
  if (res.status < 400) return { step: LABEL.fcm, status: 'ok', detail: 'A dry-run send was accepted (nothing delivered)' }
  return { step: LABEL.fcm, status: 'failed', detail: explain('fcm', res, s) }
}

const CHECKS: Record<Service, (client: GcpClient, s: Settings) => Promise<ProbeStep>> = {
  firestore: checkFirestore, auth: checkAuth, storage: checkStorage, rtdb: checkRtdb, fcm: checkFcm,
}

export const ACT_AS_STEP = 'Act as signed-in person'

/** Step 7: does the person running the test resolve to a Firebase user? Never 'failed'. */
export async function checkActAs(client: GcpClient, authCfg: Record<string, any>, settings: FirebaseSettings, tenantId: string | null, actor: FbActor | null): Promise<ProbeStep> {
  if (!actor?.userId) return { step: ACT_AS_STEP, status: 'skipped', detail: 'No signed-in person ran this test, so the email match was not checked.' }
  const email = normaliseEmail(actor.email)
  if (!email || actor.emailVerified !== true) return { step: ACT_AS_STEP, status: 'skipped', detail: 'Your UserTasks email address is not verified, so calls you make would fail (USERTASKS_EMAIL_UNVERIFIED).' }
  const ctx = { client, settings, authCfg, tenantId, files: { load: async () => { throw new Error('unused') }, store: async () => ({}) } } as unknown as FbCtx
  try {
    const found = await lookupFirebaseUserByEmail(ctx, email)
    const fallback = actAsMode(authCfg) === 'email_match_or_fixed'
    switch (found.kind) {
      case 'match': return { step: ACT_AS_STEP, status: 'ok', detail: `You (${email}) call functions as Firebase uid ${found.uid}.` }
      case 'none': return { step: ACT_AS_STEP, status: 'skipped', detail: fallback ? `No Firebase user has ${email}: your calls use the fixed uid.` : `No Firebase user has ${email}: your calls would fail (FIREBASE_USER_NOT_FOUND).` }
      case 'ambiguous': return { step: ACT_AS_STEP, status: 'skipped', detail: `${found.count} Firebase users have ${email}: your calls would fail (FIREBASE_USER_AMBIGUOUS).` }
      case 'disabled': return { step: ACT_AS_STEP, status: 'skipped', detail: `The Firebase user with ${email} is disabled: your calls would fail (FIREBASE_USER_DISABLED).` }
      case 'unverified': return { step: ACT_AS_STEP, status: 'skipped', detail: `The Firebase user with ${email} has not verified it: your calls would fail (FIREBASE_EMAIL_UNVERIFIED).` }
    }
  } catch (error: any) {
    return { step: ACT_AS_STEP, status: 'skipped', detail: `Could not look you up by email: ${String(error?.message ?? error)}` }
  }
}

export async function probeFirebase(integrationConfig: { auth_config?: Record<string, any> }, options: { tenantId?: string | null; fetchImpl?: typeof fetch; actor?: FbActor | null | (() => Promise<FbActor | null>) } = {}): Promise<FirebaseProbeResult> {
  const authCfg = integrationConfig.auth_config ?? {}
  const steps: ProbeStep[] = []
  const summary = (failed: ProbeStep | undefined, statusCode?: number): FirebaseProbeResult => {
    const okSteps = steps.filter((s) => s.status === 'ok').map((s) => s.step)
    const skipped = steps.filter((s) => s.status === 'skipped')
    if (failed) {
      const n = steps.indexOf(failed) + 1
      return { ok: false, statusCode, steps, message: `Step ${n} (${failed.step}) failed: ${failed.detail}${okSteps.length ? ` Passed: ${okSteps.join(', ')}.` : ''}` }
    }
    const actAs = steps.find((s) => s.step === ACT_AS_STEP)
    const actAsNote = actAs ? ` ${ACT_AS_STEP}: ${actAs.detail}` : ''
    const okNames = okSteps.filter((n) => n !== ACT_AS_STEP)
    return { ok: true, statusCode: 200, steps, message: `Connected to Firebase project ${firebaseSettings(authCfg).projectId}: ${okNames.join(', ')} OK.${skipped.filter((s) => s.step !== ACT_AS_STEP).map((s) => ` ${s.step} skipped: ${s.detail}`).join('')}${actAsNote}` }
  }
  let client: GcpClient
  let settings: FirebaseSettings
  try {
    const sa = parseServiceAccount(authCfg.service_account_json)
    settings = firebaseSettings(authCfg)
    if (!settings.projectId) {
      steps.push({ step: 'Service account token', status: 'failed', detail: 'No project ID: set Project ID on the connector (Firebase console → Project settings).' })
      return summary(steps[0], 400)
    }
    client = firebaseClient(authCfg, options.tenantId ?? null, { timeoutMs: 45_000, fetchImpl: options.fetchImpl })
    // Step 1: the token (a failure here is the key, not a service).
    await client.ensureToken()
    steps.push({ step: 'Service account token', status: 'ok', detail: `Signed in as ${sa.client_email}` })
  } catch (error: any) {
    const detail = error instanceof GcpAuthError || error instanceof GcpRequestError ? error.message : `Could not get a token: ${String(error?.message ?? error)}`
    steps.push({ step: 'Service account token', status: 'failed', detail })
    return summary(steps[steps.length - 1], error?.status ?? 401)
  }
  const readOnly = authCfg.access_mode === 'read_only'
  const checkSettings: Settings = { ...settings, readOnly }
  for (const service of ALL_SERVICES) {
    if (!enabledServices(authCfg.services).has(service)) {
      steps.push({ step: LABEL[service], status: 'skipped', detail: 'Not in the connector\'s Services' })
      continue
    }
    if (service === 'fcm' && readOnly) {
      steps.push({ step: LABEL[service], status: 'skipped', detail: 'Read-only connector: sending is off, so the dry run (which needs roles/firebasecloudmessaging.admin) is not attempted' })
      continue
    }
    let step: ProbeStep
    try { step = await CHECKS[service](client, checkSettings) } catch (error: any) {
      step = { step: LABEL[service], status: 'failed', detail: String(error?.message ?? error) }
    }
    steps.push(step)
    if (step.status === 'failed') return summary(step, 400)
  }
  if (actAsMode(authCfg) !== 'fixed') {
    let actor: FbActor | null = null
    try { actor = typeof options.actor === 'function' ? await options.actor() : options.actor ?? null } catch { actor = null }
    steps.push(await checkActAs(client, authCfg, settings, options.tenantId ?? null, actor))
  }
  return summary(undefined)
}
