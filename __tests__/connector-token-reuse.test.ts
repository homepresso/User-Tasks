/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and test doubles are free-form */
/**
 * Token reuse on the Google / Firebase runtime (lib/integrations/token-mint, lib/connectors/gcp/auth,
 * lib/connectors/firebase/ops/functions): the service-account access token and a Firebase user's ID
 * token are minted once for their lifetime and shared by concurrent calls; another workspace, another
 * uid or a rotated key mints its own.
 */
import { generateKeyPairSync } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
const jwt = vi.hoisted(() => ({ authorize: 0 }))
vi.mock('google-auth-library', () => ({
  JWT: class {
    constructor(public opts: any) {}
    async authorize() {
      jwt.authorize++
      await new Promise((r) => setTimeout(r, 20))
      return { access_token: `ya29.token-${jwt.authorize}`, expiry_date: Date.now() + 3_600_000 }
    }
  },
}))

import { getConnectorDefinition } from '@/lib/connectors/registry'
import { executeFirebaseReference } from '@/lib/connectors/firebase/executor'
import { clearGcpTokenCache, getGcpAccessToken } from '@/lib/connectors/gcp/auth'
import { cachedMint, clearMintedTokenCache } from '@/lib/integrations/token-mint'

const key = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const SA = JSON.stringify({ type: 'service_account', project_id: 'demo-fb', client_email: 'bot@demo-fb.iam.gserviceaccount.com', private_key: key() })

beforeEach(() => { clearGcpTokenCache(); clearMintedTokenCache(); jwt.authorize = 0 })

describe('token reuse', () => {
  it('concurrent calls share one in-flight mint; later calls reuse the token until it nears expiry', async () => {
    const cfg = { service_account_json: SA }
    const tokens = await Promise.all(Array.from({ length: 10 }, () => getGcpAccessToken(cfg, 'tenant-a')))
    expect(jwt.authorize).toBe(1)
    expect(new Set(tokens.map((t) => t.token)).size).toBe(1)
    await getGcpAccessToken(cfg, 'tenant-a')
    expect(jwt.authorize).toBe(1)
    // Another workspace, or a rotated key, never reuses it.
    await getGcpAccessToken(cfg, 'tenant-b')
    await getGcpAccessToken({ service_account_json: JSON.stringify({ ...JSON.parse(SA), private_key: key() }) }, 'tenant-a')
    expect(jwt.authorize).toBe(3)
  })

  it('cachedMint: one mint per key in flight, expired entries minted again', async () => {
    const mint = vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return { token: 't', expiresInSec: 3600 } })
    await Promise.all([1, 2, 3].map(() => cachedMint('demo', 'tenant-a', ['x'], mint)))
    expect(mint).toHaveBeenCalledTimes(1)
    const short = vi.fn(async () => ({ token: 's', expiresInSec: 30 }))
    await cachedMint('demo', 'tenant-a', ['short'], short)
    await cachedMint('demo', 'tenant-a', ['short'], short)
    // Within a minute of expiry a token is minted again.
    expect(short).toHaveBeenCalledTimes(2)
  })

  it('Cloud Functions calls: one access token and one Firebase ID token per uid, shared by concurrent calls', async () => {
    let signIns = 0
    const fetchImpl = vi.fn(async (input: any, init: any = {}) => {
      const url = String(input)
      if (url.includes('signInWithCustomToken')) {
        signIns++
        await new Promise((r) => setTimeout(r, 10))
        const uid = JSON.parse(Buffer.from(String(JSON.parse(init.body).token).split('.')[1], 'base64url').toString()).uid
        return new Response(JSON.stringify({ idToken: `id-${uid}`, expiresIn: '3600' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ result: { ok: 1, auth: init.headers?.Authorization ?? init.headers?.authorization } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const def = getConnectorDefinition('firebase')!
    const run = (uid: string) => executeFirebaseReference({
      integrationConfig: def.buildIntegrationConfig({ project_id: 'demo-fb', web_api_key: 'AIzaFAKE', default_function_uid: uid }, { service_account_json: SA }),
      reqConfig: {}, method: 'POST', rawPathTemplate: '/_firebase/fn_call', rawBodyTemplate: '', values: { function_name: 'adminGetLedger' }, queryParams: {}, timeout: 30_000,
      tenantId: 'tenant-a', integrationId: '11111111-1111-4111-8111-111111111111', fetchImpl, appUrl: 'https://ut.example.com', actor: null,
    })
    const results = await Promise.all([run('admin'), run('admin'), run('admin'), run('other')])
    expect(results.every((r) => r.status === 200)).toBe(true)
    expect(signIns).toBe(2)
    await run('admin')
    expect(signIns).toBe(2)
  })
})
