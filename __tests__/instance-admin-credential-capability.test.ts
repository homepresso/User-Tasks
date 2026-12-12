import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { capabilitiesOf, CREDENTIAL_CAPABILITIES, PERMISSION_KEYS } from '@/lib/permissions'
import { expandScopes, FIRST_PARTY_ONLY_SCOPES, OAUTH_SCOPES, withoutFirstPartyScopes } from '@/lib/oauth/scopes'

/**
 * Pen test F-6: the instance admin API (/api/v1/instance/**) respects the
 * credential's ceiling. A key or token reaches it only with the dedicated
 * `instance.admin` capability, which no role, no default and no `admin`
 * OAuth scope grants (lib/services/instance-admin/access eligibleCaller).
 */

describe('instance.admin is a capability, not a permission', () => {
  it('is not a role permission and is not in the OAuth admin scope', () => {
    expect(CREDENTIAL_CAPABILITIES).toContain('instance.admin')
    expect(PERMISSION_KEYS as readonly string[]).not.toContain('instance.admin')
    expect([...expandScopes(['admin'])]).not.toContain('instance.admin')
  })

  it('a key carries it only when its stored list names it', () => {
    expect(capabilitiesOf(['settings.edit', 'team.change_roles'])).toEqual([])
    expect(capabilitiesOf(['tasks.view_own', 'instance.admin'])).toEqual(['instance.admin'])
    expect(capabilitiesOf(null)).toEqual([])
  })

  it('the OAuth scope is first-party only and grants no workspace permission', () => {
    expect(OAUTH_SCOPES).toContain('instance:admin')
    expect(FIRST_PARTY_ONLY_SCOPES).toContain('instance:admin')
    expect(withoutFirstPartyScopes(['tasks:read', 'instance:admin'])).toEqual(['tasks:read'])
    expect([...expandScopes(['instance:admin'])]).toEqual([])
  })

  it('the CLI never requests it unless asked, and the token / key resolution maps it to the capability', () => {
    expect(readFileSync('packages/cli/src/oauth.ts', 'utf8')).toMatch(/OPT_IN_SCOPES = new Set\([^)]*'instance:admin'/)
    const apiAuth = readFileSync('lib/api-auth.ts', 'utf8')
    expect(apiAuth).toMatch(/capabilities: capabilitiesOf\(validKey\.permissions\)/)
    expect(apiAuth).toMatch(/includes\('instance:admin'\) \? \['instance\.admin'\] : \[\]/)
    expect(readFileSync('lib/services/context.ts', 'utf8')).toMatch(/capabilities: auth\.capabilities \?\? \[\]/)
  })

  it('query settings (cloud) use the same caller rule, so the Agent and plain keys are out', () => {
    expect(readFileSync('lib/services/query-settings.ts', 'utf8')).toMatch(/const actorId = eligibleCaller\(ctx\)/)
  })
})
