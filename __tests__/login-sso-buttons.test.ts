/** The login page offers a provider button only when that provider is switched on (SSO_GOOGLE / SSO_MICROSOFT). */
import { afterEach, describe, expect, it, vi } from 'vitest'

async function options(env: Record<string, string | undefined>) {
  vi.resetModules()
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase') as any
  return (await supabaseAuthProvider.loginOptions()).sso.map((o: { id: string }) => o.id)
}

describe('login SSO buttons', () => {
  const saved = { ...process.env }
  afterEach(() => { process.env = { ...saved } })
  it('shows no Google button unless SSO_GOOGLE=1', async () => {
    expect(await options({ SSO_GOOGLE: undefined, NEXT_PUBLIC_SSO_GOOGLE: undefined, SSO_MICROSOFT: undefined, NEXT_PUBLIC_SSO_MICROSOFT: undefined })).toEqual([])
    expect(await options({ SSO_GOOGLE: '1' })).toEqual(['google'])
    expect(await options({ SSO_GOOGLE: '1', SSO_MICROSOFT: '1' })).toEqual(['google', 'microsoft'])
  })
})
